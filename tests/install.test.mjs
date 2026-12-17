import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
        if [[ -n "\${FAKE_STALL_DOCKER_INFO:-}" ]]; then
          sleep "$FAKE_STALL_DOCKER_INFO"
        fi
        [[ "\${FAKE_DOCKER_DOWN:-0}" == "0" ]] || exit 1
        exit 0
        ;;
      port)
        if [[ -n "\${FAKE_DOCKER_PORT+set}" ]]; then
          [[ -n "$FAKE_DOCKER_PORT" ]] && printf '%s\\n' "$FAKE_DOCKER_PORT"
        else
          echo "127.0.0.1:443"
        fi
        exit 0
        ;;
      image)
        if [[ "\${2:-}" == "inspect" ]]; then
          if [[ -n "\${FAKE_STALL_DOCKER_INSPECT:-}" ]]; then
            sleep "$FAKE_STALL_DOCKER_INSPECT"
          fi
          target="\${@: -1}"
          if [[ -n "\${FAKE_MISSING_IMAGE:-}" && "$target" == *"$FAKE_MISSING_IMAGE"* ]]; then
            exit 1
          fi
          if [[ "\${3:-}" == "--format" ]]; then
            echo "sha256:\${FAKE_BUILD_REV:-rev1}-\${target%:*}"
          fi
          exit 0
        fi
        ;;
      --config)
        [[ $3 == manifest && $4 == inspect ]]
        if [[ -n "\${GHCR_TOKEN:-}" ]]; then
          grep -Fq "$GHCR_TOKEN" "$2/config.json"
        fi
        [[ -z "\${FAKE_MISSING_IMAGE:-}" || $5 != *"$FAKE_MISSING_IMAGE" ]]
        ;;
      build|tag|rmi)
        exit 0
        ;;
      run)
        for arg in "$@"; do
          if [[ "$arg" == curlimages/curl:* ]]; then
            shift_seen=0
            curl_args=()
            for a in "$@"; do
              if (( shift_seen )); then curl_args+=("$a"); fi
              [[ "$a" == "$arg" ]] && shift_seen=1
            done
            exec "${state}/curl-helper" "\${curl_args[@]}"
          fi
          if [[ "$arg" == alpine/openssl:* ]]; then
            shift_seen=0
            ssl_args=()
            for a in "$@"; do
              if (( shift_seen )); then ssl_args+=("$a"); fi
              [[ "$a" == "$arg" ]] && shift_seen=1
            done
            exec "${state}/openssl-helper" "\${ssl_args[@]}"
          fi
        done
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
            for ((i=idx; i<\${#args[@]}; i++)); do
              if [[ "\${args[$i]}" == *"tls\\.crt"* ]]; then
                if [[ -f "${state}/secrets/$name.crt" ]]; then
                  cat "${state}/secrets/$name.crt" | base64 | tr -d '\\n'
                else
                  printf 'FAKE-CERT' | base64 | tr -d '\\n'
                fi
                exit 0
              fi
              if [[ "\${args[$i]}" == *"tls\\.key"* ]]; then
                printf 'FAKE-KEY' | base64 | tr -d '\\n'
                exit 0
              fi
              if [[ "\${args[$i]}" == *"ADMIN_EMAIL"* ]]; then
                cat "${state}/secrets/$name.email" | base64 | tr -d '\\n'
                exit 0
              fi
              if [[ "\${args[$i]}" == *"ADMIN_PASSWORD"* ]]; then
                cat "${state}/secrets/$name.password" | base64 | tr -d '\\n'
                exit 0
              fi
            done
            exit 0
            ;;
          ingress)
            if [[ -n "\${FAKE_EXISTING_HOST:-}" ]]; then
              printf '%s' "$FAKE_EXISTING_HOST"
              exit 0
            fi
            exit 1
            ;;
          statefulset)
            [[ "\${FAKE_FAIL_GET_STS:-0}" == "0" ]] || exit 1
            printf 'statefulset.apps/kafka\\nstatefulset.apps/account-db\\nstatefulset.apps/editing\\n'
            exit 0
            ;;
          deployment)
            [[ "\${FAKE_FAIL_GET_DEPLOY:-0}" == "0" ]] || exit 1
            printf 'deployment.apps/account\\ndeployment.apps/gateway\\ndeployment.apps/web\\n'
            exit 0
            ;;
        esac
        ;;
      create)
        if [[ "\${args[$((idx+1))]:-}" == "secret" ]]; then
          sec_type="\${args[$((idx+2))]:-}"
          name="\${args[$((idx+3))]:-}"
          ns="gotion"
          dry=0
          for ((i=idx; i<\${#args[@]}; i++)); do
            if [[ "\${args[$i]}" == "--namespace" ]]; then ns="\${args[$((i+1))]}"; fi
            if [[ "\${args[$i]}" == "--dry-run=client" ]]; then dry=1; fi
          done
          key_prefix="$name"
          [[ "$ns" != "gotion" ]] && key_prefix="\${ns}-\${name}"
          touch "${state}/secrets/$key_prefix"
          for ((i=idx; i<\${#args[@]}; i++)); do
            arg="\${args[$i]}"
            case "$arg" in
              --from-file=ADMIN_EMAIL=*)
                cp "\${arg#--from-file=ADMIN_EMAIL=}" "${state}/secrets/$key_prefix.email"
                ;;
              --from-file=ADMIN_PASSWORD=*)
                cp "\${arg#--from-file=ADMIN_PASSWORD=}" "${state}/secrets/$key_prefix.password"
                ;;
              --from-file=.dockerconfigjson=*)
                cp "\${arg#--from-file=.dockerconfigjson=}" "${state}/secrets/$key_prefix.dockerconfigjson"
                ;;
              --cert=*)
                cp "\${arg#--cert=}" "${state}/secrets/$key_prefix.crt"
                ;;
              --cert)
                cp "\${args[$((i+1))]}" "${state}/secrets/$key_prefix.crt"
                ;;
            esac
          done
          if (( dry )); then
            echo "apiVersion: v1"
            echo "kind: Secret"
            echo "metadata:"
            echo "  name: $name"
            echo "  namespace: $ns"
          fi
        fi
        exit 0
        ;;
      delete)
        if [[ "\${args[$((idx+1))]:-}" == "secret" ]]; then
          name="\${args[$((idx+2))]:-}"
          rm -f "${state}/secrets/$name" "${state}/secrets/$name.email" "${state}/secrets/$name.password"
        fi
        exit 0
        ;;
      apply)
        if [[ -n "\${FAKE_STALL_APPLY:-}" ]]; then
          sleep "$FAKE_STALL_APPLY"
        fi
        if [[ "\${args[$((idx+1))]:-}" == "-k" ]]; then
          target="\${args[$((idx+2))]:-}"
          if [[ -f "$target/dynamic.yaml" ]]; then
            cp "$target/dynamic.yaml" "${state}/applied-traefik-dynamic.yaml"
            cp "$target/kustomization.yaml" "${state}/applied-traefik-kustomization.yaml"
          elif [[ -f "$target/kustomization.yaml" ]]; then
            cp "$target/kustomization.yaml" "${state}/applied-overlay.yaml"
          fi
        fi
        exit 0
        ;;
      wait|rollout)
        exit 0
        ;;
    esac
    exit 0
  `);

  const opensslBody = `
    echo "openssl $*" >> "${state}/calls.log"
    if [[ "\${1:-}" == "x509" ]]; then
      if [[ -n "\${FAKE_TLS_SANS+set}" ]]; then
        if [[ -n "$FAKE_TLS_SANS" ]]; then
          printf 'X509v3 Subject Alternative Name:\\n    %s\\n' "$FAKE_TLS_SANS"
        fi
      else
        in_file=""
        prev=""
        for arg in "$@"; do
          [[ "$prev" == "-in" ]] && in_file=$arg
          prev=$arg
        done
        if [[ -n "$in_file" && -f "$in_file" ]] && grep -q '^DNS:' "$in_file"; then
          printf 'X509v3 Subject Alternative Name:\\n    %s\\n' "$(cat "$in_file")"
        else
          printf 'X509v3 Subject Alternative Name:\\n    DNS:localhost\\n'
        fi
      fi
      exit 0
    fi
    out=""
    keyout=""
    san="DNS:localhost"
    prev=""
    for arg in "$@"; do
      case "$prev" in
        -out) out=$arg ;;
        -keyout) keyout=$arg ;;
        -addext)
          if [[ "$arg" == subjectAltName=* ]]; then
            san="\${arg#subjectAltName=}"
          fi
          ;;
      esac
      prev=$arg
    done
    [[ -n "$out" ]] && printf '%s\\n' "$san" > "$out"
    [[ -n "$keyout" ]] && echo "FAKE-KEY" > "$keyout"
    exit 0
  `;
  fake('openssl', opensslBody);
  writeFileSync(join(state, 'openssl-helper'), `#!/usr/bin/env bash\nset -euo pipefail\n${opensslBody}\n`);
  chmodSync(join(state, 'openssl-helper'), 0o755);

  const curlBody = `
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
        --data-binary|-d) body_file="\${arg#@}"; prev=""; continue ;;
        --cacert|--resolve|--connect-timeout|--max-time|-H|-c|-b) prev=""; continue ;;
      esac
      case "$arg" in
        -o|-w|-X|--data-binary|-d|--cacert|--resolve|--connect-timeout|--max-time|-H|-c|-b) prev=$arg ;;
        http://*|https://*) url=$arg ;;
      esac
    done
    if [[ "$url" == *"ghcr.io/token"* ]]; then
      code="\${FAKE_GHCR_TOKEN_CODE:-200}"
      [[ -n "$out" ]] && printf '{"token":"anon"}' > "$out"
      (( write_code )) && printf '%s' "$code"
      exit 0
    fi
    if [[ "$url" == *"github.com/kubernetes-sigs/kind"* || "$url" == *"dl.k8s.io"* ]]; then
      printf 'corrupted-binary' > "$out"
      exit 0
    fi
    if [[ "$url" == */v1/users && "$method" == "POST" ]]; then
      [[ -n "$body_file" && -f "$body_file" ]] && cp "$body_file" "${state}/register-body.json"
      code="\${FAKE_REGISTER_CODE:-201}"
      [[ -n "$out" ]] && printf '{"userId":"00000000-0000-0000-0000-000000000001"}' > "$out"
      if [[ "$code" == "000" ]]; then
        (( write_code )) && printf '000'
        exit 52
      fi
      (( write_code )) && printf '%s' "$code"
      exit 0
    fi
    if [[ "$url" == */v1/sessions && "$method" == "POST" ]]; then
      [[ -n "$body_file" && -f "$body_file" ]] && cp "$body_file" "${state}/signin-body.json"
      [[ -n "$out" ]] && : > "$out"
      count_file="${state}/signin-count"
      n=0
      [[ -f "$count_file" ]] && n=$(cat "$count_file")
      n=$((n + 1))
      echo "$n" > "$count_file"
      if [[ -n "\${FAKE_SIGNIN_SEQUENCE:-}" ]]; then
        IFS=, read -r -a seq <<< "$FAKE_SIGNIN_SEQUENCE"
        code="\${seq[$((n - 1))]:-204}"
      else
        code="\${FAKE_SIGNIN_CODE:-204}"
      fi
      if [[ -n "\${FAKE_RECOVER_ON_SIGNIN_N:-}" && "$n" -ge "$FAKE_RECOVER_ON_SIGNIN_N" && "$code" == "204" ]]; then
        touch "${state}/workspace-recovered"
      fi
      (( write_code )) && printf '%s' "$code"
      exit 0
    fi
    if [[ "$url" == */v1/directory ]]; then
      if [[ "$*" == *" -b "* ]]; then
        if [[ -n "\${FAKE_DIRECTORY_BODY:-}" && ! -f "${state}/workspace-recovered" ]]; then
          [[ -n "$out" ]] && printf '%s' "$FAKE_DIRECTORY_BODY" > "$out"
        else
          [[ -n "$out" ]] && printf '{"workspaces":[{"workspaceId":"00000000-0000-0000-0000-000000000002","name":"My workspace","role":"Admin","main":true}]}' > "$out"
        fi
        (( write_code )) && printf '200'
      else
        if [[ -n "\${FAKE_PROBE_SLEEP:-}" ]]; then
          sleep "$FAKE_PROBE_SLEEP"
        fi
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
  `;
  fake('curl', curlBody);
  writeFileSync(join(state, 'curl-helper'), `#!/usr/bin/env bash\nset -euo pipefail\n${curlBody}\n`);
  chmodSync(join(state, 'curl-helper'), 0o755);

  if (options.omitKind) unlinkSync(join(bin, 'kind'));
  if (options.omitKubectl) unlinkSync(join(bin, 'kubectl'));
  if (options.omitCurl) unlinkSync(join(bin, 'curl'));
  if (options.omitOpenssl) unlinkSync(join(bin, 'openssl'));
  if (options.existingCluster) writeFileSync(join(state, 'clusters'), `${options.existingCluster}\n`);
  if (options.existingTlsSan) {
    writeFileSync(join(state, 'secrets', 'tls'), '');
    writeFileSync(join(state, 'secrets', 'tls.crt'), `DNS:${options.existingTlsSan}\n`);
  }
  if (options.existingAdminSecret) {
    writeFileSync(join(state, 'secrets', 'initial-admin'), '');
    writeFileSync(join(state, 'secrets', 'initial-admin.email'), options.existingAdminSecret.email);
    writeFileSync(join(state, 'secrets', 'initial-admin.password'), options.existingAdminSecret.password);
  }

  let pathEnv = `${bin}:/usr/bin:/bin`;
  if (options.omitGit || options.omitKind || options.omitKubectl || options.omitCurl || options.omitOpenssl || options.omitTimeout) {
    // Isolate from any host-installed git, kind, kubectl, curl, openssl or timeout in /usr/bin (e.g. GitHub Actions runners)
    const minimal = join(dir, 'minimal');
    mkdirSync(minimal);
    const baseTools = ['bash', 'sh', 'awk', 'base64', 'cat', 'chmod', 'cp', 'dirname', 'grep', 'head', 'id', 'mkdir', 'mktemp', 'mv', 'od', 'printf', 'rm', 'sed', 'sha256sum', 'sleep', 'sort', 'touch', 'tr', 'uname'];
    if (!options.omitTimeout) baseTools.push('timeout');
    for (const tool of baseTools) {
      for (const sysDir of ['/usr/bin', '/bin']) {
        const src = join(sysDir, tool);
        if (existsSync(src)) {
          writeFileSync(join(minimal, tool), `#!/bin/sh\nexec "${src}" "$@"\n`);
          chmodSync(join(minimal, tool), 0o755);
          break;
        }
      }
    }
    pathEnv = `${bin}:${minimal}`;
  }

  const baseEnv = {
    PATH: pathEnv,
    HOME: dir,
    GOTION_BIN_DIR: cacheBin,
  };

  return {
    dir,
    bin,
    state,
    cacheBin,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
    run(args = [], extraEnv = {}, script = installScript) {
      return spawnSync('bash', [script, ...args], {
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

function installerCheckout(t) {
  const s = sandbox();
  t.after(s.cleanup);
  const checkout = join(s.dir, 'checkout');
  cpSync(k8sDir, join(checkout, 'deploy/kubernetes'), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: s.dir, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env, encoding: 'utf8' }).trim();
  git('init', '-q', '--separate-git-dir', join(s.dir, 'metadata'));
  return {
    commit(file) {
      writeFileSync(join(checkout, file), 'test');
      git('add', file);
      git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'test: add ' + file);
      return git('rev-parse', 'HEAD');
    },
    run: (extraEnv) => s.run([], extraEnv, join(checkout, 'deploy/kubernetes/install.sh')),
    tags() {
      const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
      return [...overlay.matchAll(/^ *newTag: "(.+)"$/gm)].map((m) => m[1]);
    },
    calls: s.calls,
  };
}

test('the seven images follow the installer checkout even when called from another repository', (t) => {
  const s = installerCheckout(t);
  const head = s.commit('source');
  const r = s.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.tags(), Array(7).fill(head));
});

for (const doc of ['README.md', 'CONTRIBUTING.md']) {
  test(`a partially published change to ${doc} uses one complete ancestor for all seven images`, (t) => {
    const s = installerCheckout(t);
    const published = s.commit('source');
    const head = s.commit(doc);
    const r = s.run({ FAKE_MISSING_IMAGE: 'web:' + head, GHCR_TOKEN: 'test-token' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(s.tags(), Array(7).fill(published));
    assert.ok(r.stderr.includes(published));
    assert.doesNotMatch(s.calls(), /test-token/);
  });
}

test('a missing image stops installation before changing the cluster if the manifests changed', (t) => {
  const s = installerCheckout(t);
  s.commit('README.md');
  const head = s.commit('deploy/kubernetes/new.yaml');
  const r = s.run({ FAKE_MISSING_IMAGE: 'editing:' + head });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /GHCR.*--build/);
  assert.doesNotMatch(s.calls(), /^(kind|kubectl) /m);
});

test('without Git the installer uses the single manifest tag, syncs only TLS to traefik, saves initial-admin before registration and verifies sign-in without leaking the password', () => {
  const s = sandbox({ omitGit: true });
  try {
    const r = s.run([]);
    assert.equal(r.status, 0, r.stderr);

    const calls = s.calls();
    assert.doesNotMatch(calls, /^docker build /m);
    assert.doesNotMatch(calls, /^kind load docker-image /m);
    assert.match(calls, /^kind create cluster --name gotion --config /m);
    assert.match(calls, /^kubectl --context kind-gotion create secret tls tls --namespace traefik /m);

    const secretIdx = calls.indexOf('kubectl --context kind-gotion create secret generic initial-admin');
    const regIdx = calls.indexOf('/v1/users');
    assert.ok(secretIdx >= 0 && regIdx > secretIdx, 'initial-admin Secret is saved before POST /v1/users');

    const kindCfg = readFileSync(join(s.state, 'kind-config.yaml'), 'utf8');
    assert.match(kindCfg, /containerPort: 30443/);
    assert.match(kindCfg, /hostPort: 443/);
    assert.match(kindCfg, /listenAddress: "127\.0\.0\.1"/);

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    const kustomizeTags = [...readFileSync(join(k8sDir, 'kustomization.yaml'), 'utf8').matchAll(/^ *newTag: (\S+)$/gm)].map((m) => m[1]);
    assert.equal(new Set(kustomizeTags).size, 1);
    assert.deepEqual([...overlay.matchAll(/^ *newTag: "(.+)"$/gm)].map((m) => m[1]), kustomizeTags);
    assert.doesNotMatch(overlay, /imagePullPolicy/);
    assert.doesNotMatch(overlay, /imagePullSecrets/);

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

test('fails fast before cluster creation when anonymous GHCR pull returns 401 and GHCR_TOKEN is unset', () => {
  const s = sandbox();
  try {
    const r = s.run([], { FAKE_GHCR_TOKEN_CODE: '401' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /requires authentication.*GHCR_TOKEN/);
    assert.doesNotMatch(s.calls(), /^kind create cluster /m);
  } finally {
    s.cleanup();
  }
});

test('GHCR_TOKEN creates imagePullSecret ghcr without leaking the token and attaches it to all seven workloads', () => {
  const s = sandbox();
  try {
    const token = 'ghp_superSecretTokenValue12345';
    const r = s.run(['--tag', 'abc1234'], { GHCR_TOKEN: token, GHCR_USERNAME: 'ci-bot' });
    assert.equal(r.status, 0, r.stderr);

    const dockerCfg = JSON.parse(readFileSync(join(s.state, 'secrets', 'ghcr.dockerconfigjson'), 'utf8'));
    assert.equal(dockerCfg.auths['ghcr.io'].username, 'ci-bot');
    assert.equal(dockerCfg.auths['ghcr.io'].password, token);
    assert.ok(!r.stdout.includes(token));
    assert.ok(!r.stderr.includes(token));
    assert.ok(!s.calls().includes(token));
    assert.doesNotMatch(s.calls(), /manifest inspect/);

    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /newTag: "abc1234"/);
    assert.match(overlay, /path: \/spec\/template\/spec\/imagePullSecrets\s+value: \[\{ name: ghcr \}\]/);
    assert.doesNotMatch(overlay, /imagePullPolicy/);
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

test('--build derives an immutable content-addressed tag that changes whenever built image IDs change', () => {
  const s = sandbox();
  try {
    const r1 = s.run(['--build'], { FAKE_BUILD_REV: 'rev1' });
    assert.equal(r1.status, 0, r1.stderr);
    const overlay1 = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    const tag1 = overlay1.match(/newTag: "(local-[0-9a-f]{12})"/)?.[1];
    assert.ok(tag1, `expected content-hashed tag, got:\n${overlay1}`);

    const r2 = s.run(['--build'], { FAKE_BUILD_REV: 'rev2' });
    assert.equal(r2.status, 0, r2.stderr);
    const overlay2 = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    const tag2 = overlay2.match(/newTag: "(local-[0-9a-f]{12})"/)?.[1];
    assert.ok(tag2, `expected second content-hashed tag, got:\n${overlay2}`);
    assert.notEqual(tag1, tag2, 'rebuilding with changed image contents produces a new tag');

    const calls = s.calls();
    assert.match(calls, /docker build -f .*\/services\/go\.Dockerfile --build-arg SERVICE=account -t ghcr\.io\/bending-forks\/gotion\/account:gotion-build-tmp /);
    assert.match(calls, /docker build -f .*\/services\/editing\/Dockerfile -t ghcr\.io\/bending-forks\/gotion\/editing:gotion-build-tmp /);
    assert.match(calls, /docker build -f .*\/client\/web\/Dockerfile -t ghcr\.io\/bending-forks\/gotion\/web:gotion-build-tmp /);
    assert.match(calls, new RegExp(`docker tag ghcr\\.io/bending-forks/gotion/account:gotion-build-tmp ghcr\\.io/bending-forks/gotion/account:${tag1}`));
  } finally {
    s.cleanup();
  }
});

test('--host normalizes uppercase DNS names and updates kind port mapping, Traefik dynamic host, TLS SAN, Ingress host, PUBLIC_ORIGIN and curl --resolve', () => {
  const s = sandbox();
  try {
    const r = s.run(['--host', 'Gotion.Internal', '--port', '8443', '--admin-email', 'ops@gotion.internal'], {
      GOTION_ADMIN_PASSWORD: 'p@ss"with\\quotes',
    });
    assert.equal(r.status, 0, r.stderr);

    const kindCfg = readFileSync(join(s.state, 'kind-config.yaml'), 'utf8');
    assert.match(kindCfg, /hostPort: 8443/);
    assert.match(kindCfg, /listenAddress: "0\.0\.0\.0"/);

    const calls = s.calls();
    assert.match(calls, /openssl req .* -subj \/CN=gotion -addext subjectAltName=DNS:gotion\.internal/);
    assert.match(calls, /--resolve gotion\.internal:8443:127\.0\.0\.1/);

    const traefikDyn = readFileSync(join(s.state, 'applied-traefik-dynamic.yaml'), 'utf8');
    assert.match(traefikDyn, /Host\(`gotion\.internal`\)/);
    assert.doesNotMatch(traefikDyn, /Host\(`localhost`\)/);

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

test('tag-only update on an existing custom-host/port cluster preserves host and port and rejects incompatible host, port or admin overrides before mutating the cluster', () => {
  const s = sandbox({
    existingCluster: 'gotion',
    existingTlsSan: 'gotion.internal',
    existingAdminSecret: { email: 'ops@gotion.internal', password: 'existing-valid-password' },
  });
  try {
    const env = { FAKE_DOCKER_PORT: '0.0.0.0:8443', FAKE_EXISTING_HOST: 'gotion.internal' };

    for (const [args, extra, pattern] of [
      [['--tag', 'cafebabe', '--port', '9443'], {}, /maps host port 8443.*cannot change to 9443/],
      [['--tag', 'cafebabe', '--host', 'other.internal'], {}, /configured for host 'gotion\.internal'.*cannot change to 'other\.internal'/],
      [['--tag', 'cafebabe', '--admin-email', 'other@gotion.internal'], {}, /secret\/initial-admin already exists for 'ops@gotion\.internal'/],
      [['--tag', 'cafebabe'], { GOTION_ADMIN_PASSWORD: 'different-valid-password' }, /secret\/initial-admin already exists with a different password/],
    ]) {
      const bad = s.run(args, { ...env, ...extra });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, pattern);
    }
    const callsBeforeOk = s.calls();
    assert.doesNotMatch(callsBeforeOk, /apply -k/);
    assert.doesNotMatch(callsBeforeOk, /delete job kafka-topics/);
    assert.doesNotMatch(callsBeforeOk, /kind load docker-image/);

    const ok = s.run(['--tag', 'cafebabe'], env);
    assert.equal(ok.status, 0, ok.stderr);
    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /newTag: "cafebabe"/);
    assert.match(overlay, /PUBLIC_ORIGIN=https:\/\/gotion\.internal:8443/);
    assert.match(overlay, /path: \/spec\/rules\/0\/host\s+value: "gotion\.internal"/);
    assert.match(ok.stdout, /URL:\s+https:\/\/gotion\.internal:8443/);
    assert.doesNotMatch(s.calls(), /\/v1\/users/);
    assert.match(s.calls(), /\/v1\/sessions/);
  } finally {
    s.cleanup();
  }
});

test('rejects an existing kind cluster missing or having an invalid 30443 host-port mapping before mutating anything, and probes specific published addresses', () => {
  for (const [mapping, pattern] of [
    ['', /does not map containerPort 30443\/tcp/],
    ['bad-mapping', /unexpected port mapping/],
  ]) {
    const s = sandbox({ existingCluster: 'gotion' });
    try {
      const r = s.run(['--tag', 'cafebabe'], { FAKE_DOCKER_PORT: mapping });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, pattern);
      assert.doesNotMatch(s.calls(), /apply -k/);
      assert.doesNotMatch(s.calls(), /delete job kafka-topics/);
    } finally {
      s.cleanup();
    }
  }

  for (const [mapping, expectedResolve] of [
    ['192.0.2.10:8443', '--resolve gotion.internal:8443:192.0.2.10'],
    ['[::1]:8443', '--resolve gotion.internal:8443:[::1]'],
    ['[::]:8443\n0.0.0.0:8443', '--resolve gotion.internal:8443:127.0.0.1'],
  ]) {
    const s = sandbox({ existingCluster: 'gotion', existingTlsSan: 'gotion.internal' });
    try {
      const r = s.run(['--tag', 'cafebabe'], { FAKE_DOCKER_PORT: mapping, FAKE_EXISTING_HOST: 'gotion.internal' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(s.calls().includes(expectedResolve), `expected ${expectedResolve} in calls:\n${s.calls()}`);
    } finally {
      s.cleanup();
    }
  }
});

test('annotates Traefik pod template with a TLS checksum that changes when secret/tls is replaced', () => {
  const s = sandbox({ existingCluster: 'gotion', existingTlsSan: 'localhost' });
  try {
    writeFileSync(join(s.state, 'secrets', 'tls.crt'), 'DNS:localhost\nCERT-V1\n');
    const r1 = s.run(['--tag', 'cafebabe']);
    assert.equal(r1.status, 0, r1.stderr);
    const k1 = readFileSync(join(s.state, 'applied-traefik-kustomization.yaml'), 'utf8');
    const m1 = k1.match(/gotion\.dev\/tls-sha256:\s*"([0-9a-f]{64})"/);
    assert.ok(m1, `expected TLS sha256 annotation in Traefik overlay:\n${k1}`);

    // Unchanged cert produces the exact same checksum (no spurious rollout)
    const r2 = s.run(['--tag', 'cafebabe']);
    assert.equal(r2.status, 0, r2.stderr);
    const k2 = readFileSync(join(s.state, 'applied-traefik-kustomization.yaml'), 'utf8');
    const m2 = k2.match(/gotion\.dev\/tls-sha256:\s*"([0-9a-f]{64})"/);
    assert.equal(m2?.[1], m1[1]);

    // Replaced cert produces a different checksum, triggering a Traefik rollout
    writeFileSync(join(s.state, 'secrets', 'tls.crt'), 'DNS:localhost\nCERT-V2\n');
    const r3 = s.run(['--tag', 'cafebabe']);
    assert.equal(r3.status, 0, r3.stderr);
    const k3 = readFileSync(join(s.state, 'applied-traefik-kustomization.yaml'), 'utf8');
    const m3 = k3.match(/gotion\.dev\/tls-sha256:\s*"([0-9a-f]{64})"/);
    assert.ok(m3 && m3[1] !== m1[1], 'TLS checksum must change when certificate content changes');
  } finally {
    s.cleanup();
  }
});

test('recovers custom host from retained secret/tls when Ingress does not exist yet and rejects mismatched certificates', () => {
  const s = sandbox({ existingCluster: 'gotion', existingTlsSan: 'retry.internal' });
  try {
    const r = s.run([], { FAKE_DOCKER_PORT: '0.0.0.0:8443' });
    assert.equal(r.status, 0, r.stderr);
    const overlay = readFileSync(join(s.state, 'applied-overlay.yaml'), 'utf8');
    assert.match(overlay, /PUBLIC_ORIGIN=https:\/\/retry\.internal:8443/);
    assert.match(overlay, /value: "retry\.internal"/);
    assert.match(r.stdout, /URL:\s+https:\/\/retry\.internal:8443/);
  } finally {
    s.cleanup();
  }

  const s2 = sandbox({ existingCluster: 'gotion', existingTlsSan: 'wrong.internal' });
  try {
    const r2 = s2.run([], { FAKE_DOCKER_PORT: '0.0.0.0:8443', FAKE_EXISTING_HOST: 'right.internal' });
    assert.notEqual(r2.status, 0);
    assert.match(r2.stderr, /existing secret\/tls does not cover host 'right\.internal'/);
    assert.doesNotMatch(s2.calls(), /apply -k/);
  } finally {
    s2.cleanup();
  }
});

test('keeps initial-admin Secret on ambiguous transport error during registration and reconciles on retry', () => {
  const s = sandbox();
  try {
    const failed = s.run([], { FAKE_REGISTER_CODE: '000', FAKE_SIGNIN_CODE: '503' });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /ambiguous result.*kept secret\/initial-admin/);
    assert.ok(existsSync(join(s.state, 'secrets', 'initial-admin')), 'Secret must be retained after transport error');
    const savedPw = readFileSync(join(s.state, 'secrets', 'initial-admin.password'), 'utf8');

    // Retry reconciles by signing in with the saved credentials
    const retry = s.run([], { FAKE_SIGNIN_CODE: '204' });
    assert.equal(retry.status, 0, retry.stderr);
    const signinPayload = JSON.parse(readFileSync(join(s.state, 'signin-body.json'), 'utf8'));
    assert.equal(signinPayload.password, savedPw);
  } finally {
    s.cleanup();
  }
});

test('recovers when initial-admin Secret exists from an interrupted run before registration committed', () => {
  const s = sandbox({
    existingCluster: 'gotion',
    existingAdminSecret: { email: 'admin@gotion.local', password: 'saved-before-crash-pw' },
  });
  try {
    const r = s.run([], { FAKE_SIGNIN_SEQUENCE: '401,204' });
    assert.equal(r.status, 0, r.stderr);
    const regPayload = JSON.parse(readFileSync(join(s.state, 'register-body.json'), 'utf8'));
    assert.deepEqual(regPayload, { email: 'admin@gotion.local', password: 'saved-before-crash-pw' });
  } finally {
    s.cleanup();
  }
});

test('fails and removes newly created initial-admin Secret when account already exists (409) with different credentials', () => {
  const s = sandbox();
  try {
    const r = s.run([], { FAKE_REGISTER_CODE: '409', FAKE_SIGNIN_CODE: '401' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already exists with different credentials/);
    assert.ok(!existsSync(join(s.state, 'secrets', 'initial-admin')), 'mismatched Secret was removed');
  } finally {
    s.cleanup();
  }
});

test('retries idempotent sign-in without reading Account database when directory stays empty until Admin workspace appears', () => {
  const s = sandbox();
  try {
    const r = s.run([], {
      FAKE_DIRECTORY_BODY: '{"workspaces":[]}',
      FAKE_RECOVER_ON_SIGNIN_N: '2',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(s.state, 'signin-count'), 'utf8').trim(), '2');
    assert.doesNotMatch(s.calls(), /kubectl .* exec /);
    assert.doesNotMatch(s.calls(), /\/v1\/workspaces/);
  } finally {
    s.cleanup();
  }
});

test('readiness check rejects a Viewer entry in a workspace named Admin or containing escaped role text', () => {
  for (const body of [
    '{"workspaces":[{"workspaceId":"00000000-0000-0000-0000-000000000002","name":"Admin","role":"Viewer","main":true}]}',
    '{"workspaces":[{"workspaceId":"00000000-0000-0000-0000-000000000002","name":"x\\",\\"role\\":\\"Admin\\",\\"y":"z","role":"Viewer","main":true}]}',
  ]) {
    const s = sandbox();
    try {
      const r = s.run(['--timeout', '2'], {
        FAKE_DIRECTORY_BODY: body,
      });
      assert.notEqual(r.status, 0, `must reject non-Admin directory: ${body}`);
      assert.match(r.stderr, /timed out after 2s/);
      assert.doesNotMatch(r.stdout, /Gotion is ready/);
    } finally {
      s.cleanup();
    }
  }
});

test('fails loudly when listing workloads in namespace gotion fails', () => {
  const s = sandbox();
  try {
    const r = s.run([], { FAKE_FAIL_GET_DEPLOY: '1' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /Gotion is ready/);
  } finally {
    s.cleanup();
  }
});

test('enforces the deadline on stalled Docker, setup commands, probes, and when timeout is absent from PATH', () => {
  for (const [label, opts, args, extraEnv] of [
    ['docker info', {}, ['--timeout', '2'], { FAKE_STALL_DOCKER_INFO: '15' }],
    ['docker image inspect', {}, ['--local', '--tag', 'abc123', '--timeout', '2'], { FAKE_STALL_DOCKER_INSPECT: '15' }],
    ['kubectl apply', {}, ['--timeout', '2'], { FAKE_STALL_APPLY: '15' }],
    ['kubectl apply without timeout binary', { omitTimeout: true }, ['--timeout', '2'], { FAKE_STALL_APPLY: '15' }],
  ]) {
    const s = sandbox(opts);
    try {
      const started = Date.now();
      const r = s.run(args, extraEnv);
      const elapsedMs = Date.now() - started;
      assert.notEqual(r.status, 0, `${label} must fail on timeout`);
      assert.match(r.stderr, /timed out after 2s/, `${label} stderr: ${r.stderr}`);
      assert.ok(elapsedMs < 8000, `stalled ${label} was not stopped promptly (${elapsedMs}ms)`);
    } finally {
      s.cleanup();
    }
  }

  const sProbe = sandbox();
  try {
    const r = sProbe.run(['--timeout', '1'], { FAKE_PROBE_SLEEP: '2' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /timed out after 1s/);
    assert.doesNotMatch(r.stdout, /Gotion is ready/);
  } finally {
    sProbe.cleanup();
  }
});

test('falls back to pinned Docker helper containers when curl and openssl are absent from PATH', () => {
  const s = sandbox({ omitCurl: true, omitOpenssl: true });
  try {
    const r = s.run([]);
    assert.equal(r.status, 0, r.stderr);
    const calls = s.calls();
    assert.match(calls, /^docker run --rm --network host .* curlimages\/curl:8\.17\.0 /m);
    assert.match(calls, /^docker run --rm .* alpine\/openssl:3\.5\.4 genpkey -algorithm ed25519 /m);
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

test('downloads missing kind and kubectl into GOTION_BIN_DIR and prints resolved binary paths', () => {
  const s = sandbox({ omitKind: true, omitKubectl: true });
  try {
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
    const shaTool = join(s.bin, 'sha256sum');
    writeFileSync(
      shaTool,
      `#!/usr/bin/env bash\ncase "$1" in\n  *kind.dl) echo "${kindSha}  $1" ;;\n  *kubectl.dl) echo "${kubectlSha}  $1" ;;\n  *) exit 1 ;;\nesac\n`,
    );
    chmodSync(shaTool, 0o755);

    const stub = join(s.state, 'stub-bin');
    writeFileSync(stub, `#!/usr/bin/env bash\nexit 0\n`);
    chmodSync(stub, 0o755);

    const dlCurl = join(s.bin, 'curl');
    writeFileSync(
      dlCurl,
      `#!/usr/bin/env bash\nset -euo pipefail\nout=""\nprev=""\nfor arg in "$@"; do\n  if [[ "$prev" == "-o" ]]; then out=$arg; prev=""; continue; fi\n  [[ "$arg" == "-o" ]] && { prev="-o"; continue; }\ndone\ncp "${stub}" "$out"\n`,
    );
    chmodSync(dlCurl, 0o755);

    const r = s.run(['--local', '--tag', 'abc123'], { FAKE_MISSING_IMAGE: 'account:abc123' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /local image not found/);
    assert.ok(existsSync(join(s.cacheBin, 'kind')), 'kind cached in GOTION_BIN_DIR');
    assert.ok(existsSync(join(s.cacheBin, 'kubectl')), 'kubectl cached in GOTION_BIN_DIR');

    // Full run with cached binaries absent from caller PATH prints resolved paths
    const s3 = sandbox();
    try {
      mkdirSync(s3.cacheBin, { recursive: true });
      writeFileSync(join(s3.cacheBin, 'kind'), readFileSync(join(s3.bin, 'kind')));
      writeFileSync(join(s3.cacheBin, 'kubectl'), readFileSync(join(s3.bin, 'kubectl')));
      chmodSync(join(s3.cacheBin, 'kind'), 0o755);
      chmodSync(join(s3.cacheBin, 'kubectl'), 0o755);
      unlinkSync(join(s3.bin, 'kind'));
      unlinkSync(join(s3.bin, 'kubectl'));
      const minimal = join(s3.dir, 'minimal2');
      mkdirSync(minimal);
      for (const tool of ['bash', 'sh', 'awk', 'base64', 'cat', 'chmod', 'cp', 'dirname', 'grep', 'head', 'id', 'mkdir', 'mktemp', 'mv', 'od', 'printf', 'rm', 'sed', 'sha256sum', 'sleep', 'sort', 'timeout', 'touch', 'tr', 'uname']) {
        for (const sysDir of ['/usr/bin', '/bin']) {
          const src = join(sysDir, tool);
          if (existsSync(src)) {
            writeFileSync(join(minimal, tool), `#!/bin/sh\nexec "${src}" "$@"\n`);
            chmodSync(join(minimal, tool), 0o755);
            break;
          }
        }
      }
      const r3 = s3.run([], { PATH: `${s3.bin}:${minimal}` });
      assert.equal(r3.status, 0, r3.stderr);
      assert.ok(r3.stdout.includes(`${s3.cacheBin}/kubectl --context kind-gotion get secret initial-admin`), r3.stdout);
      assert.ok(r3.stdout.includes(`${s3.cacheBin}/kind delete cluster --name gotion`), r3.stdout);
      assert.ok(r3.stdout.includes(`export PATH=${s3.cacheBin}:"$PATH"`), r3.stdout);
    } finally {
      s3.cleanup();
    }
  } finally {
    s.cleanup();
  }
});

test('rejects invalid options, IP literal hostnames and invalid credentials before touching Docker or Kubernetes', () => {
  const s = sandbox();
  try {
    const longLabel = `${'a'.repeat(64)}.local`;
    for (const [args, env, pattern] of [
      [['--unknown'], {}, /unknown option/],
      [['--port', '70000'], {}, /invalid port/],
      [['--host', 'bad host'], {}, /invalid DNS hostname/],
      [['--host', '192.0.2.10'], {}, /invalid DNS hostname/],
      [['--host', '127.0.0.1'], {}, /invalid DNS hostname/],
      [['--host', longLabel], {}, /invalid DNS hostname/],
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

test('secrets.sh rejects invalid TLS_HOST and IP literals, honors KUBECTL_CONTEXT and supports DNS hostnames longer than 64 characters with real openssl', () => {
  const s = sandbox();
  try {
    for (const bad of ['bad/host', '192.0.2.10', '127.0.0.1']) {
      const r = spawnSync('sh', [secretsScript], {
        cwd: root,
        env: { PATH: `${s.bin}:/usr/bin:/bin`, TLS_HOST: bad },
        encoding: 'utf8',
      });
      assert.notEqual(r.status, 0, `expected rejection for ${bad}`);
      assert.match(r.stderr, /invalid TLS_HOST/);
    }

    const ok = spawnSync('sh', [secretsScript], {
      cwd: root,
      env: { PATH: `${s.bin}:/usr/bin:/bin`, KUBECTL_CONTEXT: 'kind-custom', TLS_HOST: 'Demo.Local' },
      encoding: 'utf8',
    });
    assert.equal(ok.status, 0, ok.stderr);
    const calls = s.calls();
    assert.match(calls, /^kubectl --context kind-custom apply -f /m);
    assert.match(calls, /^kubectl --context kind-custom create secret generic token --namespace gotion /m);
    assert.match(calls, /^kubectl --context kind-custom create secret generic grafana --namespace gotion --from-file=GF_SECURITY_ADMIN_PASSWORD=/m);
    assert.match(calls, /openssl req .* -subj \/CN=gotion -addext subjectAltName=DNS:demo\.local/);

    // Verify with real host openssl (when installed) that a 73-character DNS hostname generates a valid cert
    if (existsSync('/usr/bin/openssl')) {
      const sReal = sandbox();
      try {
        unlinkSync(join(sReal.bin, 'openssl'));
        const longHost = 'alpha1234567890.beta123456789012.gamma123456789012.delta12345.example.com';
        assert.equal(longHost.length, 73);
        const rLong = spawnSync('sh', [secretsScript], {
          cwd: root,
          env: { PATH: `${sReal.bin}:/usr/bin:/bin`, TLS_HOST: longHost },
          encoding: 'utf8',
        });
        assert.equal(rLong.status, 0, rLong.stderr);
        const cert = new X509Certificate(readFileSync(join(sReal.state, 'secrets', 'tls.crt')));
        assert.equal(cert.subjectAltName, `DNS:${longHost}`);
      } finally {
        sReal.cleanup();
      }
    }
  } finally {
    s.cleanup();
  }
});

test('Traefik manifests run with zero Kubernetes API RBAC, disabled token automount, file-provider routing and mounted TLS Secret', () => {
  assert.ok(!existsSync(join(k8sDir, 'traefik/rbac.yaml')), 'no RBAC manifest exists for Traefik');
  assert.ok(!existsSync(join(k8sDir, 'traefik/ingress-class.yaml')), 'no unused IngressClass manifest');

  const kustomization = readFileSync(join(k8sDir, 'traefik/kustomization.yaml'), 'utf8');
  const traefik = readFileSync(join(k8sDir, 'traefik/traefik.yaml'), 'utf8');
  const dynamic = readFileSync(join(k8sDir, 'traefik/dynamic.yaml'), 'utf8');

  assert.match(kustomization, /^namespace: traefik$/m);
  assert.doesNotMatch(traefik, /kind:\s*(Cluster)?Role/);
  assert.match(traefik, /automountServiceAccountToken:\s*false/);
  assert.match(traefik, /image:\s*traefik:v3\.\d+\.\d+/);
  assert.match(traefik, /--providers\.file\.filename=\/etc\/traefik\/dynamic\/dynamic\.yaml/);
  assert.doesNotMatch(traefik, /--providers\.kubernetesingress/);
  assert.match(traefik, /runAsNonRoot:\s*true/);
  assert.match(traefik, /allowPrivilegeEscalation:\s*false/);
  assert.match(traefik, /readOnlyRootFilesystem:\s*true/);
  assert.match(traefik, /nodePort:\s*30443/);
  assert.match(traefik, /secretName:\s*tls/);

  assert.match(dynamic, /gateway\.gotion\.svc\.cluster\.local\.:8080/);
  assert.match(dynamic, /web\.gotion\.svc\.cluster\.local\.:8080/);
  assert.match(dynamic, /certFile:\s*\/etc\/traefik\/tls\/tls\.crt/);
  assert.match(dynamic, /keyFile:\s*\/etc\/traefik\/tls\/tls\.key/);
});

test('Grafana refuses to start with an empty admin password, which it would replace with its default one', () => {
  const grafana = readFileSync(join(k8sDir, 'grafana.yaml'), 'utf8');
  const script = /command: \["sh", "-c", '(.+)'\]/.exec(grafana)?.[1];
  assert.ok(script, 'grafana.yaml wraps the entrypoint in a shell check');
  const run = (password) => spawnSync('sh', ['-c', script], { env: { PATH: '/usr/bin:/bin', GF_SECURITY_ADMIN_PASSWORD: password }, encoding: 'utf8' });

  const empty = run('');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /empty GF_SECURITY_ADMIN_PASSWORD/);
  // With a password it goes on to the entrypoint of the image, which is missing here
  assert.equal(run('a0b1c2').status, 127);
  assert.match(grafana, /secretKeyRef: \{ name: grafana, key: GF_SECURITY_ADMIN_PASSWORD \}/);
});

test('backup.sh leaves Grafana running while stopping and starting Gotion', () => {
  const backupScript = join(k8sDir, 'backup.sh');
  const dir = mkdtempSync(join(tmpdir(), 'gotion-backup-'));
  const bin = join(dir, 'bin');
  const log = join(dir, 'kubectl.log');
  mkdirSync(bin);
  const kubectl = join(bin, 'kubectl');
  writeFileSync(kubectl, `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${log}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --context|--namespace) shift 2 ;;
    *) break ;;
  esac
done
case "\${1:-} \${2:-}" in
  "create configmap"|"delete configmap"|"annotate "*|"scale "*|"rollout status")
    exit 0 ;;
  "get configmap"|"get pods"|"get secret")
    exit 0 ;;
  "get deployments")
    printf 'deployment.apps/%s\\n' account discussion gateway grafana membership notification web ;;
  "get deployment.apps/grafana")
    echo "backup.sh must not touch grafana" >&2
    exit 1 ;;
  "get statefulset/editing")
    printf '2/' ;;
  "get deployment.apps/"*)
    printf '1/' ;;
  "get deployment")
    printf 'ghcr.io/bending-forks/gotion/gateway:abc1234' ;;
  "exec kafka-0")
    if [[ "$*" == *kafka-get-offsets.sh* ]]; then
      printf 'events:0:1\\n'
    else
      printf 'GROUP TOPIC PARTITION CURRENT-OFFSET LOG-END-OFFSET LAG CONSUMER-ID\\n'
      for g in account membership discussion notification editing-account editing-membership editing-pages; do
        printf '%s events 0 1 1 0 c1\\n' "$g"
      done
    fi ;;
  "exec "*-db-0)
    printf 'PGDMP' ;;
  *)
    echo "unexpected kubectl call: $*" >&2
    exit 1 ;;
esac
`);
  chmodSync(kubectl, 0o755);
  try {
    const out = join(dir, 'backup');
    const r = spawnSync('sh', [backupScript, 'create', out], {
      cwd: root,
      env: { PATH: `${bin}:/usr/bin:/bin`, KUBECTL_CONTEXT: 'kind-gotion' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(out, 'tag'), 'utf8').trim(), 'abc1234');
    const calls = readFileSync(log, 'utf8');
    assert.doesNotMatch(calls, /grafana/);
    assert.match(calls, /scale deployment\.apps\/account --replicas=0/);
    assert.match(calls, /scale statefulset\/editing --replicas=2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
