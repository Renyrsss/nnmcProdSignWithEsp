// Визуальный штамп ЭЦП (QR, ФИО, ИИН, дата) на последней странице PDF.
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import QRCode from "qrcode";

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

export const createStampedPdf = async ({
    originalBytes,
    signature,
    certData,
    signatureIndex,
    userDisplayName,
    fonts,
}) => {
    const pdfDoc = await PDFDocument.load(originalBytes);
    pdfDoc.registerFontkit(fontkit);
    // subset: вшиваем только использованные буквы. Целиком шрифты добавляли бы
    // ~150 КБ к файлу за каждую подпись.
    const font = await pdfDoc.embedFont(fonts.regular, { subset: true });
    const fontBold = await pdfDoc.embedFont(fonts.bold, { subset: true });

    const pages = pdfDoc.getPages();
    const lastPage = pages[pages.length - 1];
    const { width } = lastPage.getSize();

    const qrDataUrl = await QRCode.toDataURL(
        JSON.stringify({
            name: certData.name,
            fullName: userDisplayName,
            iin: certData.iin,
            date: certData.timestamp,
            hash: signature.substring(0, 32),
        }),
        { width: 60, margin: 1 }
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

    const drawCentered = (text, offsetY, size, textFont, color) => {
        lastPage.drawText(text, {
            x: x + stampSize / 2 - textFont.widthOfTextAtSize(text, size) / 2,
            y: y + offsetY,
            size,
            font: textFont,
            color,
        });
    };

    // ФИО из сертификата ЭЦП (или имя из базы, если в сертификате его нет)
    const gray = rgb(0.3, 0.3, 0.3);
    drawCentered(
        formatShortName(certData.name || userDisplayName),
        32,
        6,
        fontBold,
        rgb(0.1, 0.1, 0.1)
    );
    if (certData.iin) drawCentered(`ИИН: ${certData.iin}`, 22, 5, font, gray);

    const now = new Date();
    const dateStr = [now.getDate(), now.getMonth() + 1]
        .map((part) => String(part).padStart(2, "0"))
        .concat(now.getFullYear())
        .join(".");
    drawCentered(dateStr, 13, 5, font, gray);
    drawCentered("ЭЦП подтверждена", 4, 4, font, rgb(0, 0.5, 0));

    return pdfDoc.save();
};
