// TinyJS backend: start the built LAN Drop server from executables/.
// The front-end only needs getPort; all HTTP/SSE/WebRTC work is in the binary.

const PORT = Number(tjs.env.LAN_DROP_PORT) || 8787;
let child = null;

export async function init(app) {
  const paths = await app.paths();
  if (!paths.executables) return;

  const exeName = 'lan-drop-server' + (tjs.env.OS === 'Windows_NT' ? '.exe' : '');
  const spawnEnv = {
    ...tjs.env,
    PORT: String(PORT),
    NO_OPEN: '1',
    LAN_DROP_ROOT: paths.resources
  };

  const spawn = typeof app.spawnHidden === 'function'
    ? (args, opts) => app.spawnHidden(args, opts)
    : (args, opts) => tjs.spawn(args, opts);

  child = spawn([paths.executables + '/' + exeName], {
    env: spawnEnv,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore'
  });
}

export const api = {
  getPort: async () => {
    try {
      const res = await fetch('http://127.0.0.1:' + PORT + '/api/info');
      if (res.ok) {
        await res.arrayBuffer();
        return { port: PORT, ready: true, defaultPort: PORT };
      }
    } catch (_) {}
    return { port: PORT, ready: false, defaultPort: PORT };
  }
};

export async function onQuit() {
  if (!child) return;
  try { child.kill(); } catch (_) {}
}
