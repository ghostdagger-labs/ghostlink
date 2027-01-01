# Authoring the website documentation

The [docs manifest](../website/tools/docs-manifest.ts) selects the repository Markdown published on the website. Each entry sets the route, navigation label and group. Array order defines previous and next navigation. Design exports, archived specifications, roadmaps and this guide stay outside the reader.

## Write or update a page

1. Edit the canonical Markdown file, or add a new file and manifest entry. Set `group: desktopGroup` for the [desktop guide](integration/desktop.md), its protocols and acceptance pages. The **Desktop preview** group selects which SDK declarations the examples use.
2. Include YAML frontmatter with a concise `description` and quoted ISO `updated` date reflecting the last substantive review. Keep exactly one H1 for the title. H2 and H3 headings populate the contents list.
3. Use GitHub-flavored Markdown and relative repository links. The compiler maps registered pages and skill files to website routes. Other files link to GitHub. Links from desktop pages and links to desktop examples, package or crate use the pinned preview revision. Embedded HTML is disabled.
4. Keep snippets complete enough to typecheck. Mark new standalone TS/TSX/Vue examples with `<!-- docs-check: unique-filename.ts -->` immediately before their fence. Use a unique filename across the whole site. Complete Vue and React guide files use the separate `guide-file` harness.
5. Reference pages list their documented public symbols in `api` frontmatter, grouped by import entry point. `check:docs` verifies each name resolves and appears in the page body. Explain contracts, defaults, errors and ownership in prose.

Use this frontmatter shape for API references.

```yaml
---
description: "What the reader will learn or accomplish."
updated: '2026-12-31'
api:
  '@ghostdagger/ghostlink-core': [createGhostlink, GhostlinkConfig]
---
```

## Published sources and agent resources

The [compiler](../website/tools/docs-compiler.ts) generates article HTML, navigation, search and a Markdown guide index at `/llms.txt`. The index lists each guide's canonical URL, description and repository path. Use that path to resolve relative links in the raw Markdown. Each `/docs/<slug>.md` preserves the full source including frontmatter and test comments. The introduction uses `/docs/index.md`.

Edit the [agent guide](integration/agents.md) for `/docs/agents`. The compiler publishes the [skill instructions](../skills/ghostlink-integration/SKILL.md) and [agent metadata](../skills/ghostlink-integration/agents/openai.yaml) at the same paths under `/skills/ghostlink-integration/`. Review both files as public content. Keep their version and checkout guidance aligned with [the desktop guide](integration/desktop.md). Edit sources directly and leave generated Nuxt artifacts untouched.

## Preview and checks

Run these commands from the repository root with Node 24 and pnpm 11.7.0. The website build prepares the workspace declarations used by the checks.

```sh
pnpm install --frozen-lockfile
pnpm build:website
pnpm check:docs
pnpm --filter ghostlink-website typecheck
pnpm exec playwright install chromium
pnpm test:website
```

Use `pnpm dev:website` for an interactive preview and open the URL printed by Nuxt. The server watches registered Markdown pages and both skill files. Restart it after changing the manifest or compiler. Production builds prerender the registered pages and keep demo and authentication endpoints dynamic.

`pnpm check:docs` checks metadata, local links and anchors, public symbols, rendering and publication boundaries. It typechecks tagged examples without executing them. It uses separate TypeScript checks for the two sets of APIs.

| Example group | Default | With `GHOSTLINK_DOCS_PACKAGES` |
| --- | --- | --- |
| Web | Workspace declarations for core, Vue, React and server | Declarations from the four extracted web archives |
| Desktop preview | Workspace Core and Server declarations plus the complete private desktop entry point | Also check the pinned walkthrough's imperative bridge with the extracted Core and Server archives. The reactive types postdate beta.5. |

To test the published web API, verify each archive against its npm registry integrity and extract it to `<directory>/{core,vue,react,server}/package`. Point the checker at the parent directory.

```sh
GHOSTLINK_DOCS_PACKAGES=/absolute/path/to/verified-archives pnpm check:docs
```

For the complete Vue and React walkthroughs, run `pnpm check:package --manager pnpm` followed by `pnpm check:guides`. These checks prepare local release archives and exercise the apps in development and production.

## Release and evidence updates

The [release metadata](../website/app/data/release.ts) tracks the [web SDK version](releases/0.1.0-beta.5.md) in `releaseVersion` and the desktop source pin in `desktopRevision`. Verify the registry and archives before updating the web version, pinned install commands, guide manifests, API references and examples. When advancing the desktop revision, update the checkout instructions and skill together and verify the referenced files exist at that commit.

Use declarations to verify the API surface, implementation and tests for behavior, and dated compatibility records for wallet claims. Do not promote source-reviewed provider capabilities to live-wallet certification. Review origin/network constraints, session defaults, revocation semantics, supported entry points, and migration ownership on each release.

Visual baselines are reviewed against the preserved design before acceptance. Browser tests cover both themes and mobile/tablet/desktop layouts. Corrected content and expanded navigation may change page length; typography, geometry, surfaces, and control treatments should continue to match the reference. See the [reconciliation record](roadmap/documentation-page-reconciliation.md).
