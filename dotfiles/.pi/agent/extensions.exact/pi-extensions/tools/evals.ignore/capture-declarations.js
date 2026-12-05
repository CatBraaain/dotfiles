import { appendFileSync } from "node:fs";

export default function captureDeclarations(pi) {
  pi.on("before_provider_request", ({ payload }) => {
    const declarations = [
      ...(payload.tools ?? []),
      ...(payload.input ?? [])
        .filter((item) => item.type === "additional_tools" || item.type === "tool_search_output")
        .flatMap((item) => item.tools ?? []),
    ];
    const tools = declarations
      .flatMap((tool) => tool.tools ?? tool)
      .map((tool) => tool.function ?? tool);
    appendFileSync(process.env.EVAL_DECLARATIONS_FILE, JSON.stringify(tools) + "\n");
  });
}
