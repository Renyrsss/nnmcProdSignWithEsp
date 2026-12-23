import { PDFDocument } from "pdf-lib";

/** Почему файл нельзя принять как PDF; null — файл читается. */
export const getPdfProblem = async (content: Uint8Array): Promise<string | null> => {
    try {
        const pdf = await PDFDocument.load(content, {
            // Защита от изменений не мешает открыть и подписать документ.
            ignoreEncryption: true,
            updateMetadata: false,
        });
        if (pdf.getPageCount() > 0) return null;
    } catch {
        // Ниже общий ответ: подробности разбора пользователю не помогут.
    }
    return "Файл PDF повреждён или пуст. Откройте его и сохраните заново через «Печать в PDF».";
};
