import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

/** Загружает самостоятельный .ts модуль без сборки Strapi. */
export const loadTs = (relativePath) => {
    const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    const module = { exports: {} };
    new Function("module", "exports", "require", outputText)(module, module.exports, require);
    return module.exports;
};
