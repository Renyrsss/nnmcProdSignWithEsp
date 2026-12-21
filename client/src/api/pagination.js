import axios from "axios";
import { getToken } from "./auth";
import { getApiRoot } from "../config/organizations";

const PAGE_SIZE = 100; // максимум, который отдаёт сервер

/** Загружает справочник целиком: по умолчанию Strapi отдаёт только 25 записей. */
export const fetchAllPages = async (path, params = {}) => {
    const items = [];
    for (let page = 1; ; page++) {
        const response = await axios.get(`${getApiRoot()}${path}`, {
            headers: { Authorization: `Bearer ${getToken()}` },
            params: {
                ...params,
                "pagination[page]": page,
                "pagination[pageSize]": PAGE_SIZE,
            },
        });
        items.push(...(response.data?.data || []));
        const pageCount = response.data?.meta?.pagination?.pageCount || 1;
        if (page >= pageCount) return items;
    }
};
