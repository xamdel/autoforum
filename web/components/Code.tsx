// Source text with its syntax coloured. The highlighter is lowlight: highlight.js's grammars, answering with a tree
// of tokens instead of a string of HTML. It is a chunk of its own, fetched when the first file is shown; until it
// arrives, and for a file it has no grammar for or one too long to colour quickly, the text shows plain.
//
// The tree becomes React elements, so nothing in a workspace file is ever parsed as markup, and each token's colour
// comes from a class (styles/files.css): the app's content policy allows no inline styles.

import { useEffect, useMemo, useState, type ReactNode } from "react";

type Highlighter = ReturnType<typeof import("lowlight")["createLowlight"]>;

/** The part of a highlighted tree that is read here: text, and spans that carry a token's classes. */
interface Token {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: Token[];
}

/** Past this many characters a file shows plain: colouring it would hold the page up for little gain. */
const HIGHLIGHT_LIMIT = 300_000;

/** Endings the grammars do not already answer to, and the grammar that reads them. */
const LANGUAGES: Record<string, string> = {
  jsonl: "json", ndjson: "json", json5: "json", ipynb: "json", webmanifest: "json",
  cfg: "ini", conf: "ini", env: "ini",
  vue: "xml",
};

let highlighter: Highlighter | null = null;
let loading: Promise<Highlighter> | null = null;

function load(): Promise<Highlighter> {
  loading ??= import("lowlight").then(({ common, createLowlight }) => (highlighter = createLowlight(common)));
  return loading;
}

/** The grammar for a file, from its ending ("page.tsx") or, with none, its whole name ("Makefile", ".env"). */
function languageFor(path: string, known: Highlighter): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const ending = name.slice(name.lastIndexOf(".") + 1);
  for (const candidate of [LANGUAGES[ending], ending]) if (candidate && known.registered(candidate)) return candidate;
  return null;
}

function elements(tokens: Token[]): ReactNode[] {
  return tokens.map((token, index) => {
    if (token.type === "text") return token.value ?? "";
    if (token.type !== "element") return null;
    const classes = token.properties?.className;
    return <span key={index} className={Array.isArray(classes) ? classes.join(" ") : undefined}>{elements(token.children ?? [])}</span>;
  });
}

export function Code({ path, text }: { path: string; text: string }) {
  const [ready, setReady] = useState(highlighter);
  const wanted = text.length <= HIGHLIGHT_LIMIT;

  useEffect(() => {
    if (ready || !wanted) return;
    let active = true;
    // Without the highlighter the file is still readable, so a chunk that fails to load is not an error to show.
    load().then((loaded) => { if (active) setReady(loaded); }, () => undefined);
    return () => { active = false; };
  }, [ready, wanted]);

  const coloured = useMemo(() => {
    if (!ready || !wanted) return null;
    const language = languageFor(path, ready);
    if (!language) return null;
    try {
      return elements(ready.highlight(language, text).children as Token[]);
    } catch {
      return null;
    }
  }, [ready, wanted, path, text]);

  return <pre className="file-text">{coloured ?? text}</pre>;
}
