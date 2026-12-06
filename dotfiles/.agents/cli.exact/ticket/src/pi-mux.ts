export function piMuxEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:TMUX(?:_PANE)?|PSMUX_TARGET_SESSION|PSMUX_TARGET_FULL|PSMUX_ROUTE_WARM)$/i.test(key))
      delete env[key];
  }
  return env;
}

export function runPiMuxInspection(args: string[], timeout?: number) {
  const child = Bun.spawn(["pi-mux", "inspect", ...args], {
    env: piMuxEnvironment(),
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
