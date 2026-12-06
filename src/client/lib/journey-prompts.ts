import {t} from "../i18n/index.ts";
export type JourneyKey = "personal" | "team" | "knowledge";
/** 只返回用户可编辑的草稿；范围、模式、发送和写入仍由原助手处理。 */
export const journeyPrompt = (key: JourneyKey): string => t(`journey.${key}Prompt`);
