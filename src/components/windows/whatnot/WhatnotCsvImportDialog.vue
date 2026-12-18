<script lang="ts">
import { defineComponent as defineVueComponent } from "vue";
import { WhatnotCsvImportDialog } from "./WhatnotCsvImportDialog.ts";

export default defineVueComponent(WhatnotCsvImportDialog);
</script>

<template src="./WhatnotCsvImportDialog.html"></template>

<style scoped>
.whatnot-csv-title, .whatnot-csv-content { min-width: 0; }
.whatnot-csv-title > div { min-width: 0; overflow-wrap: anywhere; }
.whatnot-csv-content :deep(.whatnot-csv-preflight-stat) {
  min-width: 0;
  max-width: 100%;
  border-color: var(--app-border);
  background: var(--app-surface-solid);
  overflow-wrap: anywhere;
}
.whatnot-csv-content :deep(.v-expansion-panel-title) { min-height: 48px; overflow-wrap: anywhere; }
.whatnot-csv-content :deep(.app-mobile-preview-card__field dt),
.whatnot-csv-content :deep(.app-mobile-preview-card__field dd) { min-width: 0; overflow-wrap: anywhere; }
</style>
