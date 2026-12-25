import { ref } from 'vue';
import type { Locale } from '@shared/types';
import { en, type MessageKey } from './en';
import { zhCN } from './zh-CN';

export type { MessageKey };

export const LOCALE_OPTIONS: Array<{ value: Locale; label: string }> = [
  { value: 'en', label: 'English' },
  { value: 'zh-CN', label: '简体中文' },
];

const dictionaries: Record<Locale, Record<MessageKey, string>> = {
  en,
  'zh-CN': zhCN,
};

const currentLocale = ref<Locale>('en');

export function setLocale(next: Locale): void {
  currentLocale.value = next === 'zh-CN' ? 'zh-CN' : 'en';
}

export function t(key: MessageKey, params?: Record<string, string | number>): string {
  const dict = dictionaries[currentLocale.value] ?? en;
  let template = dict[key] ?? en[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      template = template.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return template;
}

export function useI18n() {
  return {
    locale: currentLocale,
    setLocale,
    t,
    LOCALE_OPTIONS,
  };
}
