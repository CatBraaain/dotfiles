// Search pipeline: render each engine's SERP through camoufox, parse it with
// openserp and pick the first engine that returns results (google →
// duckduckgo → bing, empty / challenge results advance to the next engine).
import { recoveryAttemptDuration, tryRecoveryBackends, type BackendEntry } from "./backends";
import {
  camoufoxRender,
  recoverCamoufoxBeforeRetry,
  shouldRetryCamoufox,
  type RenderSession,
} from "./camoufox";
import {
  CAMOUFOX_SEARCH_SESSION_KEY,
  camoufoxSessionKey,
  GOTO_RETRY_WAIT_MS,
  openserpBaseUrl,
  PARSE_TIMEOUT_MS,
  SERVER_WAIT_TIMEOUT_MS,
} from "./config";
import { ensureOpenserpServer } from "./server";
import {
  parseOpenserpResponse,
  serpUrl,
  type OpenserpSearchResult,
  type SearchEngine,
} from "./serp";
import { delay, responseDetail } from "./util";

async function openserpParse(engine: SearchEngine, html: string): Promise<OpenserpSearchResult[]> {
  await ensureOpenserpServer(AbortSignal.timeout(SERVER_WAIT_TIMEOUT_MS));
  const response = await fetch(`${openserpBaseUrl()}/${engine}/parse?format=json`, {
    method: "POST",
    headers: { "Content-Type": "text/html" },
    body: html,
    signal: AbortSignal.timeout(PARSE_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`parse: ${await responseDetail(response)}`);
  }
  return parseOpenserpResponse(await response.text());
}

export interface SearchOutcome {
  readonly engine: SearchEngine;
  readonly results: readonly OpenserpSearchResult[];
  readonly tookMs: number;
}

const SEARCH_ENGINES: readonly SearchEngine[] = ["google", "duckduckgo", "bing"];

// Spec: "engine を google → duckduckgo → bing の順で試行し、最初に成功した
// engine の結果上位 10 件を出力する"。空結果・captcha・challenge は backend
// 失敗として次の engine へ進む（tryRecoveryBackends）。
export async function searchOne(query: string, lang?: string): Promise<SearchOutcome> {
  const backends: BackendEntry<{ engine: SearchEngine; results: OpenserpSearchResult[] }>[] =
    SEARCH_ENGINES.map((engine) => [
      `camoufox+openserp(${engine})`,
      async () => {
        const searchUrl = serpUrl(engine, query, lang);
        const results = await camoufoxRender(
          searchUrl,
          camoufoxSessionKey(CAMOUFOX_SEARCH_SESSION_KEY),
          async (html, session) => {
            const parsed = await openserpParse(engine, html);
            return engine === "google"
              ? resolveGoogleResultUrls(parsed, searchUrl, session)
              : parsed;
          },
        );
        return { engine, results };
      },
    ]);
  const { payload, attempts } = await tryRecoveryBackends(
    "web search",
    backends,
    (payload) => payload.results.length === 0,
    shouldRetryCamoufox,
    recoverCamoufoxBeforeRetry,
  );
  return {
    engine: payload.engine,
    results: payload.results,
    tookMs: recoveryAttemptDuration(attempts),
  };
}

// Spec: google の /goto への link は出力順に 1件ずつ、検索ページを描画した browser
// context で解決する。解決できなかった結果は出力から除く。
async function resolveGoogleResultUrls(
  results: OpenserpSearchResult[],
  searchUrl: string,
  session: RenderSession,
): Promise<OpenserpSearchResult[]> {
  const searchOrigin = new URL(searchUrl).origin;
  const resolved: OpenserpSearchResult[] = [];
  let stopped = false;
  for (const result of absolutizeResultUrls(results, searchUrl)) {
    const gotoUrl = googleGotoUrl(result.url, searchOrigin);
    if (gotoUrl === undefined) {
      resolved.push(result);
      continue;
    }
    if (stopped) continue;
    const location = await fetchGotoLocation(session, gotoUrl);
    if (location === undefined) {
      stopped = true;
      continue;
    }
    resolved.push({ ...result, url: location });
  }
  return resolved;
}

function absolutizeResultUrls(
  results: OpenserpSearchResult[],
  searchUrl: string,
): OpenserpSearchResult[] {
  return results.map((result) => {
    if (!result.url || URL.canParse(result.url)) return result;
    return { ...result, url: URL.parse(result.url, searchUrl)?.href ?? result.url };
  });
}

function googleGotoUrl(url: string | undefined, searchOrigin: string): string | undefined {
  const parsed = url === undefined ? undefined : URL.parse(url);
  const isGotoLink = parsed?.origin === searchOrigin && parsed.pathname === "/goto";
  return isGotoLink ? url : undefined;
}

// Spec: Location が取れない・要求が失敗したときは 6秒後に 1回だけ再要求する。
async function fetchGotoLocation(session: RenderSession, url: string): Promise<string | undefined> {
  const location = await session.redirectLocation(url);
  if (location !== undefined) return location;
  await delay(GOTO_RETRY_WAIT_MS);
  return session.redirectLocation(url);
}
