/** Обрабатывает элементы параллельно, но не более limit одновременно. */
export const forEachWithLimit = async (items, limit, worker) => {
    let next = 0;
    const run = async () => {
        while (next < items.length) {
            const index = next++;
            await worker(items[index], index);
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, run)
    );
};
