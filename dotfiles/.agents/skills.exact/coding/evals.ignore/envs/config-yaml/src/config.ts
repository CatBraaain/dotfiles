export interface AppConfig {
  port: number;
  logLevel: "debug" | "info" | "warn";
}

export async function loadConfig(path: string): Promise<AppConfig> {
  const text = await Bun.file(path).text();
  return JSON.parse(text) as AppConfig;
}
