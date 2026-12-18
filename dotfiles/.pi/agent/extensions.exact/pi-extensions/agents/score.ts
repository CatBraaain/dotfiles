import { Environment, type ASTNode } from "@marcbachmann/cel-js";
import { cronMatches, parseCronExpression, type CronSchedule } from "./cron.ts";

interface ScoreVariables {
  urgency: number;
  providers: ReadonlyMap<string, { urgency: number }>;
}

export type Score = (variables: ScoreVariables, now: Date) => number;

export function compileScore(source: string): Score {
  const schedules = new Map<string, CronSchedule>();
  let clock: Date;
  const env = new Environment()
    .registerVariable("urgency", "double")
    .registerVariable("providers", "map<string, map<string, double>>")
    .registerFunction("cron(string): bool", (literal: string) =>
      cronMatches(schedules.get(literal)!, clock),
    );
  const evaluate = env.parse(source);
  const result = evaluate.check();
  if (!result.valid) throw result.error;
  if (result.type !== "double") throw new Error(`expected double, got ${result.type}`);
  collectSchedules(evaluate.ast, schedules);
  return (variables, now) => {
    clock = now;
    return evaluate(variables);
  };
}

function collectSchedules(node: ASTNode, schedules: Map<string, CronSchedule>): void {
  if (node.op === "value" || node.op === "id") return;
  if (node.op === "call" && node.args[0] === "cron") {
    const [arg] = node.args[1];
    if (arg?.op !== "value" || typeof arg.args !== "string") {
      throw new Error("cron requires a string literal");
    }
    schedules.set(arg.args, parseCronExpression(arg.args));
    return;
  }
  if (!Array.isArray(node.args)) return collectSchedules(node.args, schedules);
  for (const child of node.args.flat()) {
    if (typeof child !== "string") collectSchedules(child, schedules);
  }
}
