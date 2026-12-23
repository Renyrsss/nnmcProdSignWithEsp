// Текст штампа и QR-кода по шаблонам из настроек платформы или вида документа.

const DEFAULT_STAMP_TEMPLATE = "{{signerName}}\n{{signedAt}}\nИИН: {{iin}}";
const DEFAULT_QR_TEMPLATE =
    "Документ: {{title}}; ID: {{uid}}; Подписант: {{signerName}}; Дата: {{signedAt}}";

const MAX_STAMP_LINES = 5;
const MAX_QR_TITLE = 60;
const MAX_QR_LENGTH = 400;

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g;

const pad = (part) => String(part).padStart(2, "0");

export const formatStampDate = (value) => {
    const date = new Date(value);
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
};

const fill = (line, variables) =>
    line.replace(PLACEHOLDER, (_match, name) => variables[name] ?? "");

/** Есть ли в строке переменные и все ли они пустые («ИИН: » без ИИН). */
const hasOnlyEmptyVariables = (line, variables) => {
    const names = [...line.matchAll(PLACEHOLDER)].map((match) => match[1]);
    return names.length > 0 && names.every((name) => !variables[name]);
};

/** Шаблон вида документа важнее общего шаблона платформы. */
export const resolveStampTemplates = (settings, documentType) => ({
    qrTemplate:
        documentType?.qrTemplate || settings?.qrTemplate || DEFAULT_QR_TEMPLATE,
    stampTemplate:
        documentType?.stampTemplate ||
        settings?.stampTemplate ||
        DEFAULT_STAMP_TEMPLATE,
});

/** Строки штампа; строка, для которой нет данных, пропускается. */
export const renderStampLines = (template, variables) =>
    (template || DEFAULT_STAMP_TEMPLATE)
        .split(/\r?\n/)
        .filter((line) => !hasOnlyEmptyVariables(line, variables))
        .map((line) => fill(line, variables).replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, MAX_STAMP_LINES);

/** Длина ограничена: иначе QR размером полтора сантиметра не прочитать. */
export const renderQrText = (template, variables) => {
    const title = variables.title || "";
    return (template || DEFAULT_QR_TEMPLATE)
        .replace(PLACEHOLDER, (_match, name) =>
            name === "title" && title.length > MAX_QR_TITLE
                ? `${title.slice(0, MAX_QR_TITLE)}…`
                : (variables[name] ?? "")
        )
        .trim()
        .slice(0, MAX_QR_LENGTH);
};
