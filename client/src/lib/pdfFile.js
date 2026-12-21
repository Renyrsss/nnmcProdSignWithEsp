// Сканеры часто сохраняют файлы с расширением .PDF
const PDF_EXTENSION = /\.pdf$/i;

export const isPdfFileName = (name) => PDF_EXTENSION.test(name || "");

export const withoutPdfExtension = (name) => name.replace(PDF_EXTENSION, "");
