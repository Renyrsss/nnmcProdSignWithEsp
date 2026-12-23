import { PDFDocument } from "pdf-lib";

// Сканеры часто сохраняют файлы с расширением .PDF
const PDF_EXTENSION = /\.pdf$/i;

export const isPdfFileName = (name) => PDF_EXTENSION.test(name || "");

export const withoutPdfExtension = (name) => name.replace(PDF_EXTENSION, "");

/** Почему файл нельзя подписать; null — можно. Те же правила проверяет сервер. */
export const getPdfFileProblem = async (file, maxFileSizeMb) => {
    if (!isPdfFileName(file.name)) return "поддерживается только PDF";
    if (maxFileSizeMb && file.size > maxFileSizeMb * 1024 * 1024) {
        return `больше ${maxFileSizeMb} МБ`;
    }
    try {
        const pdf = await PDFDocument.load(await file.arrayBuffer(), {
            // Защита от изменений не мешает подписать документ.
            ignoreEncryption: true,
            updateMetadata: false,
        });
        if (pdf.getPageCount() > 0) return null;
    } catch {
        // Подробности разбора пользователю не помогут.
    }
    return "файл повреждён или пуст, сохраните его заново через «Печать в PDF»";
};
