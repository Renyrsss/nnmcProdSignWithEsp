import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

/** Загружает .ts модуль без сборки Strapi вместе с соседними .ts модулями. */
const loadFile = (url) => {
    const source = readFileSync(url, "utf8");
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const module = { exports: {} };
    const requireFrom = (name) =>
        name.startsWith(".") ? loadFile(new URL(`${name}.ts`, url)) : require(name);
    new Function("module", "exports", "require", outputText)(module, module.exports, requireFrom);
    return module.exports;
};

export const loadTs = (relativePath) => loadFile(new URL(relativePath, import.meta.url));
