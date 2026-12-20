export function runPiMuxInspection(args: string[], timeout?: number) {
  const child = Bun.spawn(["pi-mux", "inspect", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    windowsHide: true,
  });
  return Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
}
