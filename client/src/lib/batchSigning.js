// Подписание пачки: один ввод пароля на порцию документов.
import { cmsToBlob, parseCertFromSignature } from "./cms";
import { signDocuments, splitIntoPortions } from "./ncalayer";

/**
 * Подписывает документы, запрашивая пароль один раз на порцию.
 *
 * Подпись каждой порции отдаётся через onSigned сразу после её получения,
 * поэтому отмена второго окна пароля не теряет уже подписанную первую порцию.
 *
 * @param {Array<{bytes: Uint8Array}>} items
 * @param {{
 *   onPortion?: (number: number, total: number, count: number) => void,
 *   onSigned: (item: object, signature: object) => void,
 * }} callbacks
 */
export const signInPortions = async (items, { onPortion, onSigned }) => {
    const portions = splitIntoPortions(items);
    for (let i = 0; i < portions.length; i++) {
        const portion = portions[i];
        onPortion?.(i + 1, portions.length, portion.length);
        const signatures = await signDocuments(
            portion.map((item) => item.bytes)
        );
        portion.forEach((item, index) => {
            const signature = signatures[index];
            const { name, iin } = parseCertFromSignature(signature);
            onSigned(item, {
                // Для штампа нужен только префикс: сама подпись содержит
                // документ целиком, держать её строкой для пачки дорого.
                hash: signature.substring(0, 32),
                cmsBlob: cmsToBlob(signature),
                certData: { name, iin, timestamp: new Date().toISOString() },
            });
        });
    }
};
