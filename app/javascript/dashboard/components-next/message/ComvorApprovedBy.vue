<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMapGetter } from 'dashboard/composables/store';
import { useMessageContext } from './provider.js';

// Who approved a message of the AI, for the team only. The message has the id and
// never a name, because the widget of the customer can read its attributes.
// Contract: docs/contracts/reply-suggestions.md in comvor-api.

const { contentAttributes } = useMessageContext();
const { t } = useI18n();
const getAgentById = useMapGetter('agents/getAgentById');

// Nothing for someone who has left: their name is not known any more.
const name = computed(() => {
  const id = contentAttributes.value?.approvedByUserId;
  return id ? getAgentById.value(id).name : '';
});
</script>

<!-- eslint-disable-next-line vue/no-root-v-if -->
<template>
  <span
    v-if="name"
    dir="auto"
    class="me-1 min-w-0 [overflow-wrap:anywhere]"
    data-testid="comvor-approved-by"
  >
    {{ t('COMVOR_SUGGESTION.SENT_BY', { name }) }}
  </span>
</template>
