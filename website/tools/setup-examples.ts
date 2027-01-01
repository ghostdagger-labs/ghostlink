import { frameworks, platforms, setupPlan, type Platform } from '../app/data/setup';

// Exercise every reachable setup choice. Identical snippets only need compiling once.
export function setupExamples(desktop: boolean) {
  const snippets = new Map<string, string>();
  const flags = [false, true];
  for (const platform of Object.keys(platforms) as Platform[]) {
    if ((platform !== 'web') !== desktop) continue;
    for (const framework of frameworks) {
      if (desktop && framework === 'Nuxt') continue;
      if (platform === 'rust' && framework !== frameworks[0]) continue;
      for (const account of flags) for (const guest of desktop ? flags : [false]) {
        for (const login of guest && !account ? flags : [true]) {
          for (const verification of desktop && (account || guest) ? flags : [false]) {
            const { client, backend } = setupPlan({ platform, framework, login, account, guest, verification });
            for (const { code, file } of [client, backend]) snippets.set(code, file);
          }
        }
      }
    }
  }
  return Array.from(snippets, ([code, file], index) => ({ code, file: `setup-${index}-${file}` }));
}
