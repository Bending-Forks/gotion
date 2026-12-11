// Picks the jobs of ci.yml that a pull request needs from the files it changes, for the changes job:
// - the Go modules of go.work and the npm workspaces to test: a module whose folder changed, every module
//   of a language when a package of that language or a file they all build with changed, and the consumers of a service
//   whose api/ changed, those with a folder in its api/contracts/;
// - site for docs/, compose for compose.yaml, system for deploy/compose/, compose.yaml, the report's Gherkin features, and any image that
//   changed: those of the services and clients among those modules, and every image of a language when a file its images share changed;
//   kubernetes and install for deploy/kubernetes/ and the action that builds the images they load;
//   kubernetes also for any changed image and the load generator of the chaos test, and install also for the Dockerfiles, shared build files and smoke test helpers.
// A change in the CI itself runs everything. It prints one output per line, as $GITHUB_OUTPUT takes them.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

// The files outside the modules that every module of a language builds or is checked with; the integration tests run against compose.yaml,
// and the chassis generates the type of the event envelope from api/
const SHARED = {
  go: ['go.work', 'go.work.sum', '.golangci.yml', 'tests/fixtures/fitness/go/', 'compose.yaml', 'api/'],
  node: ['package.json', 'package-lock.json', '.nvmrc', 'tsconfig.base.json', 'eslint.config.mjs', '.dependency-cruiser.mjs', 'compose.yaml'],
};
// The files outside the modules that every image of a language is built with; Docker reads the .dockerignore next to a
// Dockerfile, if there is one, instead of the one at the root. release.mjs takes them too, for the commits that count for an image
export const IMAGES = {
  go: ['services/go.Dockerfile', 'services/go.Dockerfile.dockerignore', '.dockerignore', '.github/actions/image/'],
  node: ['.dockerignore', '.github/actions/image/'],
};
// The manifests of the modules, which every image of their language copies to resolve the whole workspace: the paths of the COPY
// lines of the Dockerfiles, matched as patterns, so a manifest deleted with its module counts too
const MANIFESTS = {
  go: /^(packages|services)\/[^/]+\/go\.(mod|sum)$/,
  node: /^(client|packages|services)\/[^/]+\/package\.json$/,
};
const CI = ['.github/workflows/ci.yml', '.github/scripts/changes.mjs'];

// A path ending in / names a folder, any other a file
export function jobs(files, modules) {
  const changed = (...paths) => files.some((file) => paths.some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path)));
  const all = changed(...CI);
  const shared = (lang) => changed(...SHARED[lang]) || modules.some((m) => m.lang === lang && m.dir.startsWith('packages/') && changed(`${m.dir}/`));
  // A consumer of a service whose api/ changed: named by a folder in its api/contracts/, or by a changed path there, since a deleted contract may take its folder along
  const provider = (m) => modules.some((p) => (p.consumers.includes(basename(m.dir)) && changed(`${p.dir}/api/`)) || changed(`${p.dir}/api/contracts/${basename(m.dir)}/`));
  const tested = (lang) => modules.filter((m) => m.lang === lang && (all || shared(lang) || changed(`${m.dir}/`) || provider(m))).map((m) => m.dir);
  const images = (lang) => {
    const ours = modules.filter((m) => m.lang === lang);
    const every = changed(...IMAGES[lang]) || files.some((file) => MANIFESTS[lang].test(file));
    const built = new Set(every ? ours.map((m) => m.dir) : tested(lang));
    return deployables(ours).filter((dir) => built.has(dir));
  };
  const built = [...images('go'), ...images('node')];
  const cluster = all || changed('deploy/kubernetes/', '.github/actions/image/');
  return {
    go: tested('go'),
    node: tested('node'),
    site: all || changed('docs/'),
    compose: all || changed('compose.yaml'),
    // It builds every image and starts them, since an image that builds may still fail to start
    system: all || built.length > 0 || changed('compose.yaml', 'deploy/compose/', 'docs/_includes/features/'),
    kubernetes: cluster || built.length > 0 || changed('tests/load/'),
    // The fresh installation checks Dockerfile changes, and its smoke test takes its helpers from the tests of Compose
    install: cluster || changed(...IMAGES.go, ...IMAGES.node, ...deployables(modules).flatMap((dir) => [`${dir}/Dockerfile`, `${dir}/Dockerfile.dockerignore`]), 'deploy/compose/tests/system.mjs'),
  };
}

// Every service and client has an image, which publish in ci.yml pushes; the packages have none
export function deployables(modules) {
  return modules.map((m) => m.dir).filter((dir) => /^(services|client)\//.test(dir));
}

export function modules(root = '.') {
  const read = (file) => readFileSync(`${root}/${file}`, 'utf8');
  const go = [...read('go.work').matchAll(/^\s*\.\/(\S+)/gm)].map(([, dir]) => ({ dir, lang: 'go' }));
  // The workspaces are globs of the form folder/*, and npm takes only the folders with a package.json
  const node = JSON.parse(read('package.json')).workspaces.flatMap((glob) => {
    const parent = glob.replace(/\/\*$/, '');
    return readdirSync(`${root}/${parent}`)
      .map((name) => `${parent}/${name}`)
      .filter((dir) => existsSync(`${root}/${dir}/package.json`))
      .map((dir) => ({ dir, lang: 'node' }));
  });
  return [...go, ...node].map((m) => {
    const contracts = `${root}/${m.dir}/api/contracts`;
    const consumers = existsSync(contracts) ? readdirSync(contracts, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
    return { ...m, consumers };
  });
}

// node changes.mjs BASE HEAD: the changes of the pull request since it left its base. --no-renames lists a moved file under both
// its old and its new path, so the module it left is tested too; -z gives the paths as they are, which git otherwise quotes when
// they hold a character outside ASCII
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base, head] = process.argv.slice(2);
  const files = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`], { encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const [name, value] of Object.entries(jobs(files, modules()))) console.log(`${name}=${JSON.stringify(value)}`);
}
