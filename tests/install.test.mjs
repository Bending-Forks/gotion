import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const installScript = join(root, 'deploy/kubernetes/install.sh');
const secretsScript = join(root, 'deploy/kubernetes/secrets.sh');
const k8sDir = join(root, 'deploy/kubernetes');

// Sandbox with fake docker, kind, kubectl, curl and openssl on PATH so install.sh and secrets.sh
// can be exercised without a real cluster or network access.
function sandbox(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gotion-install-'));
  const bin = join(dir, 'bin');
  const state = join(dir, 'state');
  const cacheBin = join(dir, 'cache-bin');
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(join(state, 'secrets'));

  const fake = (name, body) => {
    const file = join(bin, name);
    writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(file, 0o755);
  };

  fake('docker', `
    echo "docker $*" >> "${state}/calls.log"
    case "\${1:-}" in
      info)
        [[ "\${FAKE_DOCKER_DOWN:-0}" == "0" ]] || exit 1
        exit 0
        ;;
      image)
        if [[ "\${2:-}" == "inspect" ]]; then
          if [[ -n "\${FAKE_MISSING_IMAGE:-}" && "\${3:-}" == *"\$FAKE_MISSING_IMAGE"* ]]; then
            exit 1
          fi
          exit 0
        fi
        ;;
      build)
        exit 0
        ;;
    esac
    exit 0
  `);

  fake('kind', `
    echo "kind $*" >> "${state}/calls.log"
    case "\${1:-}" in
      get)
        if [[ "\${2:-}" == "clusters" ]]; then
          if [[ -f "${state}/clusters" ]]; then
            cat "${state}/clusters"
          fi
          exit 0
        fi
        ;;
      create)
        name=""
        cfg=""
        shift 2
        while [[ $# -gt 0 ]]; do
          case "$1" in
            --name) name=$2; shift 2 ;;
            --config) cfg=$2; shift 2 ;;
            *) shift ;;
          esac
        done
        echo "$name" >> "${state}/clusters"
        if [[ -n "$cfg" && -f "$cfg" ]]; then
          cp "$cfg" "${state}/kind-config.yaml"
        fi
        exit 0
        ;;
      export|load)
        exit 0
        ;;
    esac
    exit 0
  `);

  fake('kubectl', `
    echo "kubectl $*" >> "${state}/calls.log"
    args=("$@")
    # Strip leading --context <ctx>
    idx=0
    if [[ "\${args[0]:-}" == "--context" ]]; then
      idx=2
    fi
    cmd="\${args[$idx]:-}"
    case "$cmd" in
      get)
        kind="\${args[$((idx+1))]:-}"
        case "$kind" in
          secret)
            name="\${args[$((idx+2))]:-}"
            if [[ ! -f "${state}/secrets/$name" ]]; then
              exit 1
            fi
            # Handle -o jsonpath for tls.crt or ADMIN_EMAIL
            for ((i=idx; i<\${#args[@]}; i++)); do
              if [[ "\${args[$i]}" == *"tls\\.crt"* ]]; then
                printf 'FAKE-CERT' | base64 | tr -d '\\n'
                exit 0
              fi
              if [[ "\${args[$i]}" == *"ADMIN_EMAIL"* ]]; then
                cat "${state}/secrets/$name.email" | base64 | tr -d '\\n'
                exit 0
              fi
            done
            exit 0
            ;;
          statefulset)
            printf 'statefulset.apps/kafka\\nstatefulset.apps/account-db\\nstatefulset.apps/editing\\n'
            exit 0
            ;;
          deployment)
            printf 'deployment.apps/account\\ndeployment.apps/gateway\\ndeployment.apps/web\\n'
            exit 0
            ;;
        esac
        ;;
      create)
        if [[ "\${args[$((idx+1))]:-}" == "secret" ]]; then
          name="\${args[$((idx+3))]:-}"
          touch "${state}/secrets/$name"
          for arg in "\${args[@]}"; do
            case "$arg" in
              --from-file=ADMIN_EMAIL=*)
                cp "\${arg#--from-file=ADMIN_EMAIL=}" "${state}/secrets/$name.email"
                ;;
              --from-file=ADMIN_PASSWORD=*)
                cp "\${arg#--from-file=ADMIN_PASSWORD=}" "${state}/secrets/$name.password"
                ;;
            esac
          done
        fi
        exit 0
        ;;
      apply)
        if [[ "\${args[$((idx+1))]:-}" == "-k" ]]; then
          target="\${args[$((idx+2))]:-}"
          if [[ -f "$target/kustomization.yaml" && "$target" != *"/traefik" ]]; then
            cp "$target/kustomization.yaml" "${state}/applied-overlay.yaml"
          fi
        fi
        exit 0
        ;;
      delete|wait|rollout)
        exit 0
        ;;
    esac
    exit 0
  `);

  fake('openssl', `
    echo "openssl $*" >> "${state}/calls.log"
    out=""
    keyout=""
    prev=""
    for arg in "$@"; do
      case "$prev" in
        -out) out=$arg ;;
        -keyout) keyout=$arg ;;
      esac
      prev=$arg
    done
    [[ -n "$out" ]] && echo "FAKE-OPENSSL" > "$out"
    [[ -n "$keyout" ]] && echo "FAKE-KEY" > "$keyout"
    exit 0
  `);

  fake('curl', `
    echo "curl $*" >> "${state}/calls.log"
    out=""
    write_code=0
    method="GET"
    body_file=""
    url=""
    prev=""
    for arg in "$@"; do
      case "$prev" in
        -o) out=$arg; prev=""; continue ;;
        -w) write_code=1; prev=""; continue ;;
        -X) method=$arg; prev=""; continue ;;
        --data-binary) body_file="\${arg#@}"; prev=""; continue ;;
        --cacert|--resolve|--connect-timeout|--max-time|-H|-c|-b) prev=""; continue ;;
      esac
      case "$arg" in
        -o|-w|-X|--data-binary|--cacert|--resolve|--connect-timeout|--max-time|-H|-c|-b) prev=$arg ;;
        http://*|https://*) url=$arg ;;
      esac
    done
    if [[ "$url" == *"github.com/kubernetes-sigs/kind"* || "$url" == *"dl.k8s.io"* ]]; then
      printf 'corrupted-binary' > "$out"
      exit 0
    fi
    if [[ "$url" == */v1/users && "$method" == "POST" ]]; then
      [[ -n "$body_file" && -f "$body_file" ]] && cp "$body_file" "${state}/register-body.json"
      code="\${FAKE_REGISTER_CODE:-201}"
      [[ -n "$out" ]] && printf '{"userId":"00000000-0000-0000-0000-000000000001"}' > "$out"
      (( write_code )) && printf '%s' "$code"
      exit 0
    fi
    if [[ "$url" == */v1/sessions && "$method" == "POST" ]]; then
      [[ -n "$body_file" && -f "$body_file" ]] && cp "$body_file" "${state}/signin-body.json"
      [[ -n "$out" ]] && : > "$out"
      (( write_code )) && printf '204'
      exit 0
    fi
    if [[ "$url" == */v1/directory ]]; then
      if [[ "$*" == *" -b "* ]]; then
        [[ -n "$out" ]] && printf '{"workspaces":[{"workspaceId":"00000000-0000-0000-0000-000000000002","name":"My workspace","role":"Admin","main":true}]}' > "$out"
        (( write_code )) && printf '200'
      else
        [[ -n "$out" ]] && : > "$out"
        (( write_code )) && printf '401'
      fi
      exit 0
    fi
    if [[ "$url" == */ ]]; then
      if [[ -n "$out" ]]; then
        printf '<!doctype html><div id="root"></div>' > "$out"
      else
        printf '<!doctype html><div id="root"></div>'
      fi
      (( write_code )) && printf '200'
      exit 0
    fi
    exit 0
  `);

  if (options.omitKind) unlinkSync(join(bin, 'kind'));
  if (options.omitKubectl) unlinkSync(join(bin, 'kubectl'));
  if (options.existingCluster) writeFileSync(join(state, 'clusters'), `${options.existingCluster}\n`);
  if (options.existingAdminSecret) {
    writeFileSync(join(state, 'secrets', 'initial-admin'), '');
    writeFileSync(join(state, 'secrets', 'initial-admin.email'), options.existingAdminSecret);
  }

  const baseEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: dir,
    GOTION_BIN_DIR: cacheBin,
  };

  return {
    dir,
    state,
    cacheBin,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
    run(args = [], extraEnv = {}) {
      return spawnSync('bash', [installScript, ...args], {
        cwd: root,
        env: { ...baseEnv, ...extraEnv },
        encoding: 'utf8',
      });
    },
    calls() {
      return existsSync(join(state, 'calls.log')) ? readFileSync(join(state, 'calls.log'), 'utf8') : '';
    },
  };
}

test('default install uses the single GHCR tag, sets up kind + Traefik + Secrets + initial admin without leaking the password', () => {
  const s = sandbox();
  try {
    const r = s.run([]);
    assert.equal(r.status, 0, r.stderr);

    const calls = s.calls();
    assert.doesNotMatch(calls, /^docker build /m);
    assert.doesNotMatch(calls, /^kind load docker-image /m);
    assert.match(calls, /^kind create cluster --name gotion --config /m);
    assert.match(calls, /^kubectl --context kind-gotion apply -k .*\/deploy\/kubernetes\/traefik$/m);
    assert.match(calls, /^kubectl --context kind-gotion rollout status deployment\/traefik --namespace traefik /m);
    assert.match(calls, /^kubectl --context kind-gotion delete job kafka-topics --namespace gotion --ignore-not-found$/m);
    assert.match(calls, /^kubectl --context kind-gotion wait --namespace gotion --for=condition=Complete job\/kafka-topics /m);
    assert.match(calls, /^kubectl --context kind-gotion rollout status statefulset\.apps\/editing --namespace gotion /m);
    assert.match(calls, /^kubectl --context kind-gotion create secret generic initial-admin --namespace gotion /m);

    const kindCfg = readFileSync(join(s.state, 'kind-config.yaml'), 'utf8');
    assert.match(kindCfg, /containerPort: 30443/);
    assert.match(kindCfg, /hostPort: 443/);
    assert.match(kindCfg, /listenAddress: "127\.0\.0\.1"/);

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    const kustomizeTags = [...readFileSync(join(k8sDir, 'kustomization.yaml'), 'utf8').matchAll(/^ *newTag: (\S+)$/gm)].map((m) => m[1]);
    assert.equal(new Set(kustomizeTags).size, 1);
    assert.match(overlay, new RegExp(`newTag: "${kustomizeTags[0]}"`));
    assert.doesNotMatch(overlay, /imagePullPolicy/);

    const savedPassword = readFileSync(join(s.state, 'secrets', 'initial-admin.password'), 'utf8');
    assert.equal(savedPassword.length, 32);
    assert.equal(readFileSync(join(s.state, 'secrets', 'initial-admin.email'), 'utf8'), 'admin@gotion.local');
    assert.ok(!r.stdout.includes(savedPassword), 'password must not appear in stdout');
    assert.ok(!r.stderr.includes(savedPassword), 'password must not appear in stderr');
    assert.match(r.stdout, /URL:\s+https:\/\/localhost/);
    assert.match(r.stdout, /Admin:\s+admin@gotion\.local/);
  } finally {
    s.cleanup();
  }
});

test('--local --tag loads all seven local images before applying manifests and sets imagePullPolicy Never', () => {
  const s = sandbox();
  try {
    const r = s.run(['--local', '--tag', 'deadbeef1234']);
    assert.equal(r.status, 0, r.stderr);

    const calls = s.calls();
    assert.doesNotMatch(calls, /^docker build /m);
    const loadIdx = calls.indexOf('kind load docker-image --name gotion ');
    const applyIdx = calls.indexOf('kubectl --context kind-gotion apply -k ');
    assert.ok(loadIdx >= 0, 'kind load docker-image was called');
    assert.ok(loadIdx < applyIdx, 'kind load happens before applying manifests');
    for (const svc of ['account', 'membership', 'editing', 'discussion', 'notification', 'gateway', 'web']) {
      assert.match(calls, new RegExp(`docker image inspect ghcr\\.io/bending-forks/gotion/${svc}:deadbeef1234`));
      assert.match(calls, new RegExp(`ghcr\\.io/bending-forks/gotion/${svc}:deadbeef1234`));
    }

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /newTag: "deadbeef1234"/);
    assert.match(overlay, /imagePullPolicy\s+value: Never/);
    assert.match(overlay, /kind: StatefulSet\s+name: \^\(editing\)\$/);
  } finally {
    s.cleanup();
  }
});

test('--local fails fast when a required local image is missing', () => {
  const s = sandbox();
  try {
    const r = s.run(['--local', '--tag', 'abc123'], { FAKE_MISSING_IMAGE: 'editing:abc123' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /local image not found:.*editing:abc123/);
    assert.doesNotMatch(s.calls(), /^kind create cluster /m);
  } finally {
    s.cleanup();
  }
});

test('--build builds all seven images from their Dockerfiles with tag local and loads them into kind', () => {
  const s = sandbox();
  try {
    const r = s.run(['--build']);
    assert.equal(r.status, 0, r.stderr);

    const calls = s.calls();
    assert.match(calls, /docker build -f .*\/services\/go\.Dockerfile --build-arg SERVICE=account -t ghcr\.io\/bending-forks\/gotion\/account:local /);
    assert.match(calls, /docker build -f .*\/services\/editing\/Dockerfile -t ghcr\.io\/bending-forks\/gotion\/editing:local /);
    assert.match(calls, /docker build -f .*\/client\/web\/Dockerfile -t ghcr\.io\/bending-forks\/gotion\/web:local /);
    assert.match(calls, /^kind load docker-image --name gotion /m);

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /newTag: "local"/);
    assert.match(overlay, /imagePullPolicy\s+value: Never/);
  } finally {
    s.cleanup();
  }
});

test('--host and --port update kind port mapping, TLS host, Ingress host, PUBLIC_ORIGIN and curl --resolve', () => {
  const s = sandbox();
  try {
    const r = s.run(['--host', 'gotion.internal', '--port', '8443', '--admin-email', 'ops@gotion.internal'], {
      GOTION_ADMIN_PASSWORD: 'p@ss"with\\quotes',
    });
    assert.equal(r.status, 0, r.stderr);

    const kindCfg = readFileSync(join(s.state, 'kind-config.yaml'), 'utf8');
    assert.match(kindCfg, /hostPort: 8443/);
    assert.match(kindCfg, /listenAddress: "0\.0\.0\.0"/);

    const calls = s.calls();
    assert.match(calls, /openssl req .* -subj \/CN=gotion\.internal -addext subjectAltName=DNS:gotion\.internal/);
    assert.match(calls, /--resolve gotion\.internal:8443:127\.0\.0\.1/);

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /PUBLIC_ORIGIN=https:\/\/gotion\.internal:8443/);
    assert.match(overlay, /path: \/spec\/tls\/0\/hosts\/0\s+value: "gotion\.internal"/);
    assert.match(overlay, /path: \/spec\/rules\/0\/host\s+value: "gotion\.internal"/);

    const payload = JSON.parse(readFileSync(join(s.state, 'register-body.json'), 'utf8'));
    assert.deepEqual(payload, { email: 'ops@gotion.internal', password: 'p@ss"with\\quotes' });
    assert.ok(!r.stdout.includes('p@ss"with\\quotes'));
  } finally {
    s.cleanup();
  }
});

test('re-running on an existing cluster keeps the cluster and existing initial-admin Secret', () => {
  const s = sandbox({ existingCluster: 'gotion', existingAdminSecret: 'admin@gotion.local' });
  try {
    const r = s.run(['--tag', 'cafebabe']);
    assert.equal(r.status, 0, r.stderr);

    const calls = s.calls();
    assert.doesNotMatch(calls, /^kind create cluster /m);
    assert.match(calls, /^kind export kubeconfig --name gotion$/m);
    assert.doesNotMatch(calls, /\/v1\/users/);
    assert.match(r.stdout, /kind cluster 'gotion' already exists, keeping it/);
    assert.match(r.stdout, /secret\/initial-admin kept/);
  } finally {
    s.cleanup();
  }
});

test('handles an already-registered admin account (409) without creating a mismatched Secret', () => {
  const s = sandbox();
  try {
    const r = s.run([], { FAKE_REGISTER_CODE: '409' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!existsSync(join(s.state, 'secrets', 'initial-admin')));
    assert.match(r.stdout, /already exists, keeping it/);
    assert.doesNotMatch(r.stdout, /get secret initial-admin/);
  } finally {
    s.cleanup();
  }
});

test('rejects a downloaded binary whose SHA-256 checksum does not match', () => {
  const s = sandbox({ omitKind: true });
  try {
    const r = s.run([]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /checksum mismatch/);
    assert.ok(!existsSync(join(s.cacheBin, 'kind')));
  } finally {
    s.cleanup();
  }
});

test('downloads missing kind and kubectl into GOTION_BIN_DIR once SHA-256 matches', () => {
  const s = sandbox({ omitKind: true, omitKubectl: true });
  try {
    const bin = join(s.dir, 'bin');
    // Fake sha256sum outputs the pinned Linux/Darwin checksum for each downloaded tool so the install path completes
    const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'amd64'}`;
    const kindSha = {
      'linux-amd64': 'aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d',
      'linux-arm64': '20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2',
      'darwin-amd64': '5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0',
      'darwin-arm64': '0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f',
    }[platform];
    const kubectlSha = {
      'linux-amd64': 'dbb78632a3ce9f64c5dbe98bf4200d3063ef67f806745cdf95caf0e1497f4ca8',
      'linux-arm64': '266da77a984d697e61062c7e37ddfee81b95804913ea7e564a9188a04784d871',
      'darwin-amd64': 'c05ca5243893c412800aae8f5fbec76408775bc4df5bff20c0d174cc8a51f410',
      'darwin-arm64': '8d1fa50cc2f7d4bce004a0fd91c3e4d25cb4f8af4ba72c0ca2f6087c594b4e70',
    }[platform];
    const shaTool = join(bin, 'sha256sum');
    writeFileSync(
      shaTool,
      `#!/usr/bin/env bash\ncase "$1" in\n  *kind.dl) echo "${kindSha}  $1" ;;\n  *kubectl.dl) echo "${kubectlSha}  $1" ;;\n  *) exit 1 ;;\nesac\n`,
    );
    chmodSync(shaTool, 0o755);
    // Have fake curl write working executable stubs for kind and kubectl, then fail fast on cluster list so we only verify download + cache
    const dlCurl = join(bin, 'curl');
    writeFileSync(
      dlCurl,
      `#!/usr/bin/env bash\nset -euo pipefail\nout=""\nurl=""\nprev=""\nfor arg in "$@"; do\n  if [[ "$prev" == "-o" ]]; then out=$arg; prev=""; continue; fi\n  [[ "$arg" == "-o" ]] && { prev="-o"; continue; }\n  [[ "$arg" == https://* ]] && url=$arg\ndone\nprintf '#!/usr/bin/env bash\\nexit 42\\n' > "$out"\n`,
    );
    chmodSync(dlCurl, 0o755);

    const r = s.run(['--local', '--tag', 'abc123'], { FAKE_MISSING_IMAGE: 'account:abc123' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /local image not found/);
    assert.ok(existsSync(join(s.cacheBin, 'kind')), 'kind cached in GOTION_BIN_DIR');
    assert.ok(existsSync(join(s.cacheBin, 'kubectl')), 'kubectl cached in GOTION_BIN_DIR');
  } finally {
    s.cleanup();
  }
});

test('secrets.sh honors KUBECTL_CONTEXT when set', () => {
  const s = sandbox();
  try {
    const r = spawnSync('sh', [secretsScript], {
      cwd: root,
      env: { PATH: `${join(s.dir, 'bin')}:/usr/bin:/bin`, KUBECTL_CONTEXT: 'kind-custom', TLS_HOST: 'demo.local' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const calls = s.calls();
    assert.match(calls, /^kubectl --context kind-custom apply -f /m);
    assert.match(calls, /^kubectl --context kind-custom create secret generic token --namespace gotion /m);
    assert.match(calls, /openssl req .* -subj \/CN=demo\.local -addext subjectAltName=DNS:demo\.local/);
  } finally {
    s.cleanup();
  }
});

test('rejects invalid options and credentials before touching Docker or Kubernetes', () => {
  const s = sandbox();
  try {
    for (const [args, env, pattern] of [
      [['--unknown'], {}, /unknown option/],
      [['--port', '70000'], {}, /invalid port/],
      [['--host', 'bad host'], {}, /invalid hostname/],
      [['--cluster', 'Bad_Name'], {}, /invalid cluster name/],
      [['--tag', 'bad tag'], {}, /invalid image tag/],
      [['--timeout', '0'], {}, /invalid timeout/],
      [['--admin-email', 'not-an-email'], {}, /invalid admin email/],
      [[], { GOTION_ADMIN_PASSWORD: 'short' }, /8 to 128 characters/],
    ]) {
      const r = s.run(args, env);
      assert.notEqual(r.status, 0, `expected failure for ${args.join(' ')}`);
      assert.match(r.stderr, pattern);
    }
    assert.equal(s.calls(), '');
  } finally {
    s.cleanup();
  }
});

test('secrets.sh rejects invalid TLS_HOST values', () => {
  const s = sandbox();
  try {
    const r = spawnSync('sh', [secretsScript], {
      cwd: root,
      env: { PATH: `${join(s.dir, 'bin')}:/usr/bin:/bin`, TLS_HOST: 'bad/host' },
      encoding: 'utf8',
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /invalid TLS_HOST/);
  } finally {
    s.cleanup();
  }
});

test('Traefik manifests configure a default IngressClass, non-root securityContext and NodePort 30443 in namespace traefik', () => {
  const kustomization = readFileSync(join(k8sDir, 'traefik/kustomization.yaml'), 'utf8');
  const ingressClass = readFileSync(join(k8sDir, 'traefik/ingress-class.yaml'), 'utf8');
  const traefik = readFileSync(join(k8sDir, 'traefik/traefik.yaml'), 'utf8');

  assert.match(kustomization, /^namespace: traefik$/m);
  assert.match(ingressClass, /ingressclass\.kubernetes\.io\/is-default-class:\s*"true"/);
  assert.match(ingressClass, /controller:\s*traefik\.io\/ingress-controller/);
  assert.match(traefik, /image:\s*traefik:v3\.\d+\.\d+/);
  assert.match(traefik, /--entrypoints\.websecure\.http\.tls=true/);
  assert.match(traefik, /runAsNonRoot:\s*true/);
  assert.match(traefik, /allowPrivilegeEscalation:\s*false/);
  assert.match(traefik, /readOnlyRootFilesystem:\s*true/);
  assert.match(traefik, /nodePort:\s*30443/);
});
