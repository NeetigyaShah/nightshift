import fs from 'node:fs';
let f='test/autopilot-live.test.ts', s=fs.readFileSync(f,'utf8');
const r=(a,b)=>{ if(!s.includes(a)) throw Error(a); s=s.replaceAll(a,()=>b); };
r("// Real Tirion, Git and test sandbox against a fake model and a local remote: set","// Linux only. Real Tirion, Git and test sandbox against a fake model and a local remote: set");
r("skip: !binary && 'NIGHTCREW_TIRION not set'","skip: (process.platform !== 'linux' || !binary) && 'needs Linux and NIGHTCREW_TIRION'");
r("  const linux = process.platform === 'linux';\n",""); r("linux ? homedir() : tmpdir()","homedir()"); r("import { homedir, tmpdir }","import { homedir }");
r("process.platform === 'linux' && (Object","(Object"); r("'secrets.json'))}))) throw","'secrets.json'))})) throw");r("if ((Object.keys","if (Object.keys");
r("linux ? sandboxedTests(gitDirectory) : (cwd, args, timeoutMs) => runProgram(args[0]!, args.slice(1), { cwd, timeoutMs, merge: true })","sandboxedTests(gitDirectory)"); r("import { runProgram, ","import { ");
r(" git(clone, 'config', 'core.autocrlf', 'false');","");
fs.writeFileSync(f,s);
f='.github/workflows/linux-setup.yml'; s=fs.readFileSync(f,'utf8');
r("paths: [scripts/**,","paths: [start.sh, scripts/**, src/start.ts, src/autopilot*.ts, test/autopilot*.test.ts,");
s=s.trimEnd()+`
  start:
    # Installs everything start.sh needs, then takes one issue to a proven pull request with a fake model and a local remote.
    runs-on: ubuntu-24.04
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: Install tools with the start command
        run: bash start.sh --tools-only
      - name: Run it again
        run: bash start.sh --tools-only
      - name: Test the whole path with real Tirion
        run: |
          export PATH=$HOME/.local/share/nightcrew/node-v22.24.0-linux-x64/bin:$HOME/.local/bin:$PATH
          NIGHTCREW_TIRION=$(readlink -f "$(command -v tirion)") node --test test/autopilot.test.ts test/autopilot-live.test.ts
      - name: Check that the example fork installs and tests in the sandbox
        run: |
          export PATH=$HOME/.local/share/nightcrew/node-v22.24.0-linux-x64/bin:$HOME/.local/bin:$PATH
          git clone --quiet --depth 1 https://github.com/NeetigyaShah/prettier "$HOME/fork"
          cat > /tmp/check.ts <<'T'
          const { cleanEnv, detectCommands, runProgram, sandboxedTests } = await import(process.cwd() + '/src/autopilot-host.ts');
          const root = process.env.HOME + '/fork', commands = await detectCommands(root);
          const timed = async (name: string, work: () => Promise<{ code: number; output: string }>) => {
            const start = Date.now(), result = await work();
            console.log(name, 'exit', result.code, Math.round((Date.now() - start) / 1000) + 's\\n' + result.output.slice(-2500));
            if (result.code) process.exitCode = 1;
          };
          await timed('install', () => runProgram(commands.install[0], commands.install.slice(1), { cwd: root, merge: true, timeoutMs: 600_000, env: cleanEnv({ CI: 'true' }) }));
          const tests = sandboxedTests(root + '/.git');
          await timed('one folder', () => tests(root, [...commands.test, 'tests/format/js/arrows'], 600_000));
          await timed('full suite', () => tests(root, commands.suite, 1_800_000));
          T
          node /tmp/check.ts
`;
fs.writeFileSync(f,s);
