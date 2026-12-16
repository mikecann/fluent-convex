import oracles from "@tanstack/eslint-plugin-oracles";
import mikecannLint from "mikecann-lint";

// This package is a library, not a React app. Methods named use() are the
// builder's middleware hook, so the React hook rules stay off src/.
export default [
  ...(await mikecannLint({
    root: import.meta.dirname,
    notReact: ["src/**"],
  })),
  oracles.configs.recommended,
  oracles.configs.production,
];
