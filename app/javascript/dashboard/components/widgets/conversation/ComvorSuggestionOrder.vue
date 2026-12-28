<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { formatMinor } from 'dashboard/helper/comvorSuggestionHelper';

const props = defineProps({
  order: { type: Object, required: true },
});

const { t } = useI18n();

// In a narrow pane a long order shows its first lines and the sum of the rest.
const LINES_WHEN_NARROW = 4;

const showsAll = ref(false);

const money = minor => formatMinor(minor, props.order.currency);

const lines = computed(() =>
  props.order.lines.map(line => ({
    text: t('COMVOR_SUGGESTION.ORDER.LINE', {
      name: line.variant ? `${line.name} (${line.variant})` : line.name,
      quantity: line.quantity,
    }),
    amount: money(line.line_minor),
  }))
);
const folded = computed(() =>
  showsAll.value ? [] : props.order.lines.slice(LINES_WHEN_NARROW)
);
const foldedAmount = computed(() =>
  money(folded.value.reduce((sum, line) => sum + line.line_minor, 0))
);
</script>

<template>
  <div
    class="self-start rounded-lg border border-solid border-n-slate-6 bg-n-solid-1 px-3 py-1.5"
    data-testid="suggestion-order"
  >
    <div
      v-for="(line, index) in lines"
      :key="index"
      class="flex justify-between gap-3 py-px"
      :class="{
        'hidden group-data-[wide]/suggestion:flex':
          folded.length && index >= LINES_WHEN_NARROW,
      }"
      data-testid="suggestion-order-line"
    >
      <span dir="auto" class="min-w-0 [overflow-wrap:anywhere]">
        {{ line.text }}
      </span>
      <span class="shrink-0 whitespace-nowrap tabular-nums">
        {{ line.amount }}
      </span>
    </div>
    <div
      v-if="folded.length"
      class="flex items-center justify-between gap-3 py-px group-data-[wide]/suggestion:hidden"
    >
      <button
        type="button"
        dir="auto"
        class="relative !p-0 font-semibold !text-start text-[length:inherit] leading-[inherit] text-n-iris-11 [@media(hover:hover)]:hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-n-brand after:absolute after:-inset-x-1 after:-inset-y-3 after:content-['']"
        data-testid="suggestion-more-items"
        @click="showsAll = true"
      >
        {{
          t(
            'COMVOR_SUGGESTION.ORDER.MORE_ITEMS',
            { count: folded.length },
            folded.length
          )
        }}
      </button>
      <span class="shrink-0 whitespace-nowrap tabular-nums">
        {{ foldedAmount }}
      </span>
    </div>
    <div v-if="order.fulfilment" class="flex justify-between gap-3 py-px">
      <span dir="auto" class="min-w-0 [overflow-wrap:anywhere]">
        {{ order.fulfilment }}
      </span>
      <span class="shrink-0 whitespace-nowrap tabular-nums">
        {{ money(order.fee_minor) }}
      </span>
    </div>
    <div
      class="mt-0.5 flex flex-wrap justify-between gap-x-3 border-0 border-t border-solid border-n-slate-4 pt-1"
    >
      <span dir="auto" class="min-w-0 [overflow-wrap:anywhere]">
        <template v-if="order.payment">
          {{ t('COMVOR_SUGGESTION.ORDER.PAY', { method: order.payment }) }}
        </template>
      </span>
      <strong class="ms-auto whitespace-nowrap font-semibold tabular-nums">
        {{
          t('COMVOR_SUGGESTION.ORDER.TOTAL', {
            amount: money(order.total_minor),
          })
        }}
      </strong>
    </div>
  </div>
</template>
