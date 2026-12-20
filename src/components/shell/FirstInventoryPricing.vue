<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { formatLocalizedNumber } from "../../app-core/i18n/index.ts";
import { calculateFirstInventoryEstimate } from "../../app-core/shared/first-inventory-pricing.ts";
import type { FirstInventoryPurchaseDraft, LotType } from "../../types/app.ts";
import { useShellPorts } from "./shellPorts.ts";

const ports = useShellPorts();
const previewType = ref<LotType | null>(null);
const cost = ref("");
const quantity = ref("");
const currency = computed(() => ports.systemPricingDefaults.sellingCurrency);
const totalCost = computed(() => Number(cost.value.trim().replace(",", ".")));
const itemCount = computed(() => Number(quantity.value));
const validCost = computed(() => /^(?:\d+(?:[.,]\d{0,2})?|[.,]\d{1,2})$/.test(cost.value.trim())
  && Number.isFinite(totalCost.value) && totalCost.value > 0);
const validQuantity = computed(() => /^\d+$/.test(quantity.value.trim())
  && Number.isSafeInteger(itemCount.value) && itemCount.value > 0);
const purchase = computed<FirstInventoryPurchaseDraft | null>(() => {
  if (!previewType.value || !validCost.value || !validQuantity.value) return null;
  return { lotType: previewType.value, totalCost: totalCost.value, quantity: itemCount.value, currency: currency.value };
});
const estimate = computed(() => purchase.value
  ? calculateFirstInventoryEstimate(purchase.value, ports.systemPricingDefaults, ports.hasProAccess)
  : null);
const textField = ref<{ focus(): void } | null>(null);

function selectPreviewType(lotType: LotType) {
  previewType.value = lotType;
  cost.value = "";
  quantity.value = lotType === "singles" ? "1" : "";
  void nextTick(() => textField.value?.focus());
}

function continueWithPurchase() {
  if (purchase.value && estimate.value) ports.startGuidedOnboarding(purchase.value.lotType, purchase.value);
}

function formatMoney(value: number) {
  return `${formatLocalizedNumber(value, ports.preferredLanguage)} ${currency.value}`;
}

</script>

<template>
  <v-card id="guided-onboarding-card" class="mb-4 onboarding-intro-card" elevation="4">
    <v-card-text class="onboarding-intro-card__content">
      <h1 class="onboarding-intro-card__title">
        {{ ports.t(previewType === "bulk" ? "onboardingBulkCta" : previewType === "singles" ? "onboardingSinglesCta" : "onboardingIntroTitle") }}
      </h1>
      <template v-if="!previewType">
        <p class="onboarding-intro-card__body">{{ ports.t("onboardingIntroBody") }}</p>
        <div class="onboarding-intro-card__options">
          <v-btn variant="outlined" color="primary" class="onboarding-intro-card__option"
            :aria-label="ports.t('onboardingBulkCta')" @click="selectPreviewType('bulk')">
            <v-icon start>mdi-package-variant</v-icon>
            <span>
              <strong>{{ ports.t("onboardingBulkCta") }}</strong>
              <small>{{ ports.t("onboardingBulkSummary") }}</small>
            </span>
          </v-btn>
          <v-btn variant="outlined" color="primary" class="onboarding-intro-card__option"
            :aria-label="ports.t('onboardingSinglesCta')" @click="selectPreviewType('singles')">
            <v-icon start>mdi-cards-outline</v-icon>
            <span>
              <strong>{{ ports.t("onboardingSinglesCta") }}</strong>
              <small>{{ ports.t("onboardingSinglesSummary") }}</small>
            </span>
          </v-btn>
        </div>
      </template>
      <template v-else>
        <p class="onboarding-intro-card__body">
          {{ ports.t(previewType === "bulk" ? "onboardingPreviewBulkHint" : "onboardingPreviewSinglesHint") }}
        </p>
        <div class="onboarding-intro-card__fields">
          <v-text-field ref="textField" v-model="cost" variant="outlined" density="comfortable" inputmode="decimal" hide-details="auto"
            :error-messages="cost.trim() && !validCost ? ports.t('onboardingPreviewInvalidCost') : []"
            :label="ports.t('onboardingPreviewCost', { currency })" />
          <v-text-field v-model="quantity" variant="outlined" density="comfortable" inputmode="numeric" hide-details="auto"
            :error-messages="quantity.trim() && !validQuantity ? ports.t('onboardingPreviewInvalidQuantity') : []"
            :label="ports.t(previewType === 'bulk' ? 'onboardingPreviewBulkQuantity' : 'onboardingPreviewSinglesQuantity')" />
        </div>
        <p v-if="previewType === 'bulk' && currency === 'USD'" class="text-caption">
          {{ ports.t("onboardingPreviewImportDuty") }}
        </p>
        <div v-if="estimate" role="status" class="onboarding-intro-card__result">
          <span>{{ ports.t("onboardingPreviewSuggested") }}</span>
          <strong>{{ formatMoney(estimate.price) }}</strong>
          <small>{{ ports.t("onboardingPreviewAssumptions", {
            cost: formatMoney(estimate.costPerItem), fees: formatMoney(estimate.fees),
            target: estimate.target
          }) }}</small>
        </div>
        <p v-else-if="purchase" role="alert" class="text-error">{{ ports.t("onboardingPreviewUnavailable") }}</p>
      </template>
      <div class="onboarding-intro-card__actions">
        <v-btn v-if="estimate" data-testid="onboarding-preview-setup" variant="flat" color="primary"
          class="app-touch-target onboarding-intro-card__continue" @click="continueWithPurchase">
          {{ ports.t("onboardingPreviewContinue") }}
        </v-btn>
        <v-btn v-if="previewType" variant="text" class="app-touch-target" @click="previewType = null">
          {{ ports.t("commonBack") }}
        </v-btn>
        <v-btn variant="text" class="app-touch-target" @click="ports.dismissGuidedOnboarding">
          {{ ports.t("onboardingSkipCta") }}
        </v-btn>
      </div>
    </v-card-text>
  </v-card>
</template>
