// Browsers and phones both have these. The rest of the browser is left out on purpose: the package runs without it.
declare function setTimeout(fn: () => void, ms?: number): number;
declare function clearTimeout(id: number | undefined): void;
