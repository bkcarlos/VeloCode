import { computed } from 'vue';
import type { CanonicalApprovalMode } from '@shared/types';
import { useI18n } from './i18n';

export function useApprovalModes() {
  const { t } = useI18n();
  return computed<Array<{ value: CanonicalApprovalMode; label: string; desc: string }>>(() => [
    { value: 'default', label: t('composer.modeDefaultLabel'), desc: t('composer.modeDefaultDesc') },
    { value: 'acceptEdits', label: t('composer.modeAcceptEditsLabel'), desc: t('composer.modeAcceptEditsDesc') },
    { value: 'plan', label: t('composer.modePlanLabel'), desc: t('composer.modePlanDesc') },
    { value: 'auto', label: t('composer.modeAutoLabel'), desc: t('composer.modeAutoDesc') },
    { value: 'dontAsk', label: t('composer.modeDontAskLabel'), desc: t('composer.modeDontAskDesc') },
    { value: 'bypassPermissions', label: t('composer.modeBypassLabel'), desc: t('composer.modeBypassDesc') },
  ]);
}
