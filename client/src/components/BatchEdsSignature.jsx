import React, { useState } from "react";
import { CheckCircle, FileText, Loader2, Shield } from "lucide-react";
import { getCurrentUser } from "../api/auth";
import { getSigningSettings } from "../api/documents";
import { signInPortions } from "../lib/batchSigning";
import { createStampedPdf, loadStampFonts } from "../lib/signatureStamp";
import { resolveStampTemplates } from "../lib/stampTemplate";

/**
 * Подписывает несколько файлов автора за один ввод пароля.
 * onComplete получает результаты в том же порядке, что и files.
 */
export default function BatchEdsSignature({
    files,
    titles,
    documentType,
    getDocumentUid,
    onComplete,
}) {
    const [isSigning, setIsSigning] = useState(false);
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const [stampedCount, setStampedCount] = useState(0);

    const signAll = async () => {
        setIsSigning(true);
        setError("");
        setStampedCount(0);
        setMessage("Подготовка файлов...");
        try {
            const user = getCurrentUser();
            const fullName = user?.fullName || user?.username || "";
            const [fonts, settings] = await Promise.all([
                loadStampFonts(),
                getSigningSettings(),
            ]);
            const templates = resolveStampTemplates(settings, documentType);
            const items = await Promise.all(
                files.map(async (file) => ({
                    bytes: new Uint8Array(await file.arrayBuffer()),
                }))
            );

            await signInPortions(items, {
                onPortion: (number, total) =>
                    setMessage(
                        total === 1
                            ? "Выберите ключ ЭЦП и введите пароль один раз"
                            : `Часть ${number} из ${total}: введите пароль в окне NCALayer`
                    ),
                onSigned: (item, signature) => {
                    item.signature = signature;
                },
            });

            setMessage("Пароль больше не нужен. Добавляем штампы...");
            const results = [];
            for (const [index, { bytes, signature }] of items.entries()) {
                const { certData, cmsBlob } = signature;
                const stamped = await createStampedPdf({
                    originalBytes: bytes,
                    certData,
                    signatureIndex: 0,
                    userDisplayName: fullName,
                    fonts,
                    stamp: {
                        title: titles[index],
                        uid: getDocumentUid(files[index]),
                        ...templates,
                    },
                });
                results.push({
                    pdf: new Blob([stamped], { type: "application/pdf" }),
                    cms: cmsBlob,
                    signature: { type: "eds", fullName, ...certData },
                });
                setStampedCount(results.length);
            }
            onComplete(results);
        } catch (err) {
            console.error("Ошибка массового подписания:", err);
            setError(err?.message || "Не удалось подписать документы");
            setIsSigning(false);
        }
    };

    return (
        <div className='bg-indigo-50 rounded-xl p-6'>
            <div className='mb-4 max-h-64 overflow-y-auto space-y-2'>
                {files.map((file, index) => {
                    const isDone = index < stampedCount;
                    const Icon = isDone ? CheckCircle : FileText;
                    return (
                        <div
                            key={index}
                            className={`flex items-center gap-2 p-2 rounded-lg text-sm ${
                                isDone
                                    ? "bg-green-50 text-green-800"
                                    : "bg-white text-gray-700"
                            }`}>
                            <Icon className='w-4 h-4 flex-shrink-0' />
                            <span className='truncate'>
                                {titles[index] || file.name}
                            </span>
                        </div>
                    );
                })}
            </div>

            {error ? (
                <div role='alert' className='p-4 rounded-lg mb-4 bg-red-100 text-red-800'>
                    {error}
                </div>
            ) : (
                <div role='status' className='p-4 rounded-lg mb-4 bg-blue-100 text-blue-800 text-sm'>
                    {isSigning
                        ? message
                        : "Пароль от ЭЦП нужно ввести один раз на все файлы. Если их общий объём большой, NCALayer попросит пароль ещё раз для следующей части. NCALayer должен быть запущен."}
                </div>
            )}

            <button
                onClick={signAll}
                disabled={isSigning}
                className='w-full py-3 px-6 rounded-lg font-semibold flex items-center justify-center gap-2 transition-colors bg-indigo-600 hover:bg-indigo-700 text-white disabled:bg-gray-300 disabled:text-gray-500 disabled:cursor-not-allowed'>
                {isSigning ? (
                    <Loader2 className='w-5 h-5 animate-spin' />
                ) : (
                    <Shield className='w-5 h-5' />
                )}
                {isSigning ? "Подписание..." : `Подписать все файлы (${files.length})`}
            </button>
        </div>
    );
}
