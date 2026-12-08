<script setup lang="ts">
import { FlaskConical } from 'lucide-vue-next';
import Panel from '@/components/Panel.vue';
import EmptyState from '@/components/EmptyState.vue';
import StatusPill from '@/components/StatusPill.vue';

const fields = [
  { k: '配置指纹', v: 'method + base + lora/quant 规范化哈希，用于判断"是否同一实验"' },
  { k: '环境快照', v: 'Python / torch / CUDA / 驱动版本，保证结果可复现' },
  { k: '数据集版本', v: '指向 dataset_versions，校验和变化时实验标记 stale' },
  { k: '结果指标', v: 'final_loss / best_eval_loss，来自真实训练事件' },
];
</script>

<template>
  <div class="mx-auto w-full max-w-[1180px] px-5 py-4">
    <Panel title="实验记录" subtitle="记录完整配置与环境信息，而不是只保存一个 loss 数字">
      <template #actions>
        <StatusPill label="Phase 4" tone="info" dot />
      </template>

      <EmptyState
        title="暂无实验记录"
        description="实验会在训练完成后自动归档：完整配置 + 环境快照 + 数据集版本 + 指标，支持跨实验参数对比。"
      >
        <template #icon>
          <FlaskConical :size="16" />
        </template>
      </EmptyState>

      <table class="ft-table mt-2">
        <tbody>
          <tr v-for="f in fields" :key="f.k">
            <td class="w-[100px] font-medium text-ink">{{ f.k }}</td>
            <td class="text-muted">{{ f.v }}</td>
          </tr>
        </tbody>
      </table>
    </Panel>
  </div>
</template>
