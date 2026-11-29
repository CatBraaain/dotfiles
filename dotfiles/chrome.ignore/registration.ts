export const webStoreUpdateUrl = "https://clients2.google.com/service/update2/crx";

export type RegistrationPlan = { register: readonly string[]; unregister: readonly string[] };

export async function readRegistrationPlan(): Promise<RegistrationPlan> {
  return parseRegistrationPlan(
    await Bun.file(new URL("./extensions.yaml", import.meta.url)).text(),
  );
}

export function parseRegistrationPlan(source: string): RegistrationPlan {
  const config = Bun.YAML.parse(source);
  if (
    !isMapping(config) ||
    Object.keys(config).some((key) => key !== "register" && key !== "unregister")
  ) {
    throw new Error("extensions.yaml must contain register and unregister mappings");
  }

  const plan = {
    register: readIds(config.register, "register"),
    unregister: readIds(config.unregister, "unregister"),
  };
  validateRegistrationPlan(plan);
  return plan;
}

export function validateRegistrationPlan(plan: RegistrationPlan): void {
  const ids = [...plan.register, ...plan.unregister];
  const invalidId = ids.find((id) => id.length !== 32 || /[^a-p]/.test(id));
  if (invalidId !== undefined) {
    throw new Error(`Invalid Chrome extension ID: ${JSON.stringify(invalidId)}`);
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error("Each Chrome extension ID must appear only once in the registration plan");
  }
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readIds(value: unknown, key: keyof RegistrationPlan): string[] {
  if (isMapping(value)) {
    const ids = Object.values(value);
    if (ids.every((id): id is string => typeof id === "string")) return ids;
  }
  throw new Error(`extensions.yaml: ${key} must map extension names to ID strings`);
}
