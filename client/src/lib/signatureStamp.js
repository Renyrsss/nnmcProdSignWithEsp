// Визуальный штамп ЭЦП (QR, ФИО, ИИН, дата) на последней странице PDF.
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import QRCode from "qrcode";
import { formatStampDate, renderQrText, renderStampLines } from "./stampTemplate";

let fontsPromise = null;

/** Шрифты лежат рядом с приложением: штамп не зависит от доступа к Google. */
export const loadStampFonts = () => {
    if (!fontsPromise) {
        const load = async (name) => {
            const response = await fetch(`${import.meta.env.BASE_URL}fonts/${name}`);
            if (!response.ok) throw new Error(`Шрифт ${name}: ${response.status}`);
            return response.arrayBuffer();
        };
        fontsPromise = Promise.all([
            load("Roboto-Regular.ttf"),
            load("Roboto-Bold.ttf"),
        ]).then(([regular, bold]) => ({ regular, bold }));
        fontsPromise.catch(() => {
            fontsPromise = null; // дать повторить загрузку
        });
    }
    return fontsPromise;
};

// Фамилия И.О.
export const formatShortName = (fullName) => {
    const [last, first, middle] = (fullName || "").trim().split(/\s+/);
    if (!first) return last || "";
    return middle
        ? `${last} ${first.charAt(0)}.${middle.charAt(0)}.`
        : `${last} ${first.charAt(0)}.`;
};

const MIN_STAMP_FONT_SIZE = 3;

/** Подбирает кегль, при котором строка помещается; длинную строку обрезает. */
const fitText = (text, font, size, maxWidth) => {
    let fitted = size;
    while (
        fitted > MIN_STAMP_FONT_SIZE &&
        font.widthOfTextAtSize(text, fitted) > maxWidth
    ) {
        fitted -= 0.5;
    }
    let value = text;
    while (
        value.length > 1 &&
        font.widthOfTextAtSize(value, fitted) > maxWidth
    ) {
        value = `${value.slice(0, -2)}…`;
    }
    return { text: value, size: fitted };
};

/**
 * Ставит штамп и возвращает новый PDF.
 *
 * Файл с защитой от изменений возвращается без штампа, как есть: юридическую
 * силу несёт подпись CMS, а не картинка.
 *
 * @param stamp название и номер документа и шаблоны из настроек:
 *   { title, uid, qrTemplate, stampTemplate }
 */
export const createStampedPdf = async ({
    originalBytes,
    certData,
    signatureIndex,
    userDisplayName,
    fonts,
    stamp = {},
}) => {
    const pdfDoc = await PDFDocument.load(originalBytes, {
        ignoreEncryption: true,
    });
    if (pdfDoc.isEncrypted) return originalBytes;
    pdfDoc.registerFontkit(fontkit);
    // subset: вшиваем только использованные буквы. Целиком шрифты добавляли бы
    // ~150 КБ к файлу за каждую подпись.
    const font = await pdfDoc.embedFont(fonts.regular, { subset: true });
    const fontBold = await pdfDoc.embedFont(fonts.bold, { subset: true });

    const pages = pdfDoc.getPages();
    const lastPage = pages[pages.length - 1];
    const { width } = lastPage.getSize();

    const signedAt = certData.timestamp || new Date().toISOString();
    // ФИО из сертификата ЭЦП (или имя из базы, если в сертификате его нет)
    const signerName = certData.name || userDisplayName || "";
    const variables = {
        title: stamp.title || "",
        uid: stamp.uid || "",
        iin: certData.iin || "",
    };

    const qrDataUrl = await QRCode.toDataURL(
        renderQrText(stamp.qrTemplate, {
            ...variables,
            signerName,
            signedAt: new Date(signedAt).toLocaleString("ru-RU"),
        }) || " ",
        // Целое число точек на модуль: при сжатии до 60 px мелкий QR не читался.
        { scale: 4, margin: 1, errorCorrectionLevel: "L" }
    );
    const qrImage = await pdfDoc.embedPng(qrDataUrl);

    const qrSize = 45;
    const stampSize = 95;
    const stampGap = 10;
    const margin = 12;

    const stampsPerRow = Math.max(
        1,
        Math.floor((width - 2 * margin) / (stampSize + stampGap))
    );
    const row = Math.floor(signatureIndex / stampsPerRow);
    const col = signatureIndex % stampsPerRow;
    const x = width - margin - stampSize - col * (stampSize + stampGap);
    const y = margin + row * (stampSize + stampGap);

    lastPage.drawRectangle({
        x,
        y,
        width: stampSize,
        height: stampSize,
        borderColor: rgb(0.2, 0.5, 0.8),
        borderWidth: 1,
        color: rgb(0.97, 0.98, 1),
        opacity: 0.95,
    });
    lastPage.drawImage(qrImage, {
        x: x + (stampSize - qrSize) / 2,
        y: y + stampSize - qrSize - 5,
        width: qrSize,
        height: qrSize,
    });

    const drawCentered = (value, offsetY, maxSize, textFont, color) => {
        const { text, size } = fitText(value, textFont, maxSize, stampSize - 6);
        lastPage.drawText(text, {
            x: x + stampSize / 2 - textFont.widthOfTextAtSize(text, size) / 2,
            y: y + offsetY,
            size,
            font: textFont,
            color,
        });
    };

    const lines = renderStampLines(stamp.stampTemplate, {
        ...variables,
        signerName: formatShortName(signerName),
        signedAt: formatStampDate(signedAt),
    });
    // Между QR и подвалом 20 пунктов: чем больше строк, тем они плотнее.
    const lineStep = Math.min(10, 20 / Math.max(1, lines.length - 1));
    lines.forEach((line, index) => {
        drawCentered(
            line,
            33 - index * lineStep,
            Math.min(index === 0 ? 6 : 5, lineStep),
            index === 0 ? fontBold : font,
            index === 0 ? rgb(0.1, 0.1, 0.1) : rgb(0.3, 0.3, 0.3)
        );
    });
    drawCentered("ЭЦП подтверждена", 4, 4, font, rgb(0, 0.5, 0));

    return pdfDoc.save();
};
