<script setup lang="ts">
/**
 * 图标（Liquid Glass 版）
 *
 * 跟之前那套细描边线性图标的差别，按 Apple HIG《App icons》的几条来的：
 * - 用「填充 + 重叠的半透明形状」表达层级，不用 1.2–1.7px 的细描边
 *   （HIG：outline shape ✗ / filled shape ✓，「避免极细的线宽和尖角」）；
 * - 单个图标只用 2–4 个形状，靠 opacity 差分层（hierarchical 渲染）；
 * - 不做自己画的模糊、投影、斜面（HIG：「让系统去加 blur 之类的效果」），
 *   高光交给外层 .glass / .nav 的 inset 高光去给。
 */
defineProps<{
  name:
    | 'overview' | 'connections' | 'jobs' | 'modeling' | 'dataapi' | 'bell' | 'runs' | 'plus'
    | 'metrics' | 'lineage' | 'quality' | 'catalog' | 'settings' | 'health' | 'mv'
    | 'menu' | 'close' | 'chevron-down' | 'chevron-right' | 'search' | 'check' | 'warning'
    | 'info' | 'more' | 'trash' | 'arrow-left'
  size?: number
}>()
</script>

<template>
  <svg
    class="app-ico"
    :width="size ?? 20"
    :height="size ?? 20"
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    focusable="false"
  >
    <g fill="currentColor">
      <!-- 概览：四宫格，靠透明度分出前景/背景 -->
      <template v-if="name === 'overview'">
        <rect x="3" y="3" width="8" height="8" rx="2.6" />
        <rect x="13" y="3" width="8" height="8" rx="2.6" opacity=".55" />
        <rect x="3" y="13" width="8" height="8" rx="2.6" opacity=".55" />
        <rect x="13" y="13" width="8" height="8" rx="2.6" opacity=".82" />
      </template>

      <!-- 连接：两个端点 + 一根斜向连杆。三个填充形状叠在一起，重叠处自然加深 -->
      <template v-else-if="name === 'connections'">
        <rect x="9.9" y="4.35" width="4.2" height="15.3" rx="2.1" opacity=".3"
              transform="rotate(45 12 12)" />
        <circle cx="6.6" cy="6.6" r="4.4" />
        <circle cx="17.4" cy="17.4" r="4.4" opacity=".55" />
      </template>

      <!-- 任务：两层叠放的「表 / 批次」 -->
      <template v-else-if="name === 'jobs'">
        <rect x="3.5" y="3.8" width="17" height="6.8" rx="3.4" />
        <rect x="3.5" y="13.4" width="17" height="6.8" rx="3.4" opacity=".5" />
      </template>

      <!-- 建模台：三层递减的横条，ODS 宽进 → DWD 窄出（漏斗） -->
      <template v-else-if="name === 'modeling'">
        <rect x="3" y="3.6" width="18" height="4.6" rx="2.3" />
        <rect x="6" y="9.7" width="12" height="4.6" rx="2.3" opacity=".66" />
        <rect x="9" y="15.8" width="6" height="4.6" rx="2.3" opacity=".42" />
      </template>

      <!-- 数据接口：一个圆角方块（接口）+ 右侧一根连接线，表示「对外」 -->
      <template v-else-if="name === 'dataapi'">
        <rect x="3.2" y="5.2" width="10.4" height="13.6" rx="3.2" />
        <rect x="15.4" y="10.6" width="5.4" height="2.8" rx="1.4" opacity=".66" />
      </template>

      <!-- 推送：铃铛形体 + 右上一颗点，表示「有消息要推出去」 -->
      <template v-else-if="name === 'bell'">
        <path d="M12 3.4a5.6 5.6 0 0 0-5.6 5.6c0 4.2-1.1 5.9-1.9 7.1h15c-.8-1.2-1.9-2.9-1.9-7.1A5.6 5.6 0 0 0 12 3.4Z" />
        <rect x="9.4" y="18.2" width="5.2" height="2.6" rx="1.3" opacity=".62" />
        <circle cx="18.6" cy="5.4" r="2.4" opacity=".85" />
      </template>

      <!-- 运行监控：三根圆角柱状，中间那根是当前 -->
      <template v-else-if="name === 'runs'">
        <rect x="4" y="10" width="4.4" height="10" rx="2.2" opacity=".5" />
        <rect x="9.8" y="4.5" width="4.4" height="15.5" rx="2.2" />
        <rect x="15.6" y="7.5" width="4.4" height="12.5" rx="2.2" opacity=".72" />
      </template>

      <!-- 指标（语义层）：左对齐的阶梯条 + 一颗「值」——聚合出来的数字，不是明细 -->
      <template v-else-if="name === 'metrics'">
        <rect x="3.2" y="3.6" width="17.6" height="5.2" rx="2.6" />
        <rect x="3.2" y="10.4" width="12.2" height="4.4" rx="2.2" opacity=".66" />
        <rect x="3.2" y="16.2" width="7.4" height="4.2" rx="2.1" opacity=".44" />
      </template>

      <!-- 血缘：左上游一个节点，下游两个节点，两根粗连杆（填充胶囊，不用细描边） -->
      <template v-else-if="name === 'lineage'">
        <path d="M5 9.7 17.5 7.2M5 14.3 17.5 16.8" fill="none" stroke="currentColor"
              stroke-width="3" stroke-linecap="round" opacity=".34" />
        <circle cx="5" cy="12" r="3.9" />
        <circle cx="19" cy="6" r="2.9" opacity=".6" />
        <circle cx="19" cy="18" r="2.9" opacity=".78" />
      </template>

      <!-- 质量：一层柔光圆盘 + 一个实心对勾（对勾 4 个顶点，没有尖角细线） -->
      <template v-else-if="name === 'quality'">
        <circle cx="12.9" cy="12" r="9.4" opacity=".16" />
        <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" />
      </template>

      <!-- 资产目录：一本书/一叠目录的形体，靠书脊与标签的 opacity 分前后景 -->
      <template v-else-if="name === 'catalog'">
        <rect x="4" y="3.4" width="16" height="17.2" rx="3.6" opacity=".62" />
        <rect x="8.2" y="3.4" width="2.2" height="17.2" rx="1.1" opacity=".3" />
        <rect x="12.6" y="8.2" width="4.8" height="2.4" rx="1.2" />
      </template>

      <!-- 设置：两条滑杆 + 两个旋钮（4 个填充形状，不用齿轮的尖齿） -->
      <template v-else-if="name === 'settings'">
        <rect x="3.2" y="6.4" width="17.6" height="3.2" rx="1.6" opacity=".38" />
        <circle cx="16" cy="8" r="2.9" />
        <rect x="3.2" y="14.4" width="17.6" height="3.2" rx="1.6" opacity=".38" />
        <circle cx="8.4" cy="16" r="2.9" opacity=".78" />
      </template>

      <!-- 数据健康：圆角底 + 十字（医疗），靠 opacity 分前后景 -->
      <template v-else-if="name === 'health'">
        <rect x="3.2" y="3.6" width="17.6" height="16.8" rx="5.6" opacity=".18" />
        <rect x="6.2" y="10.9" width="11.6" height="2.2" rx="1.1" opacity=".62" />
        <rect x="10.9" y="6.2" width="2.2" height="11.6" rx="1.1" />
      </template>

      <!-- 物化视图：一块「预计算结果」叠在底座上（2 个形状 + 1 个底衬） -->
      <template v-else-if="name === 'mv'">
        <rect x="3.6" y="13.2" width="16.8" height="7.2" rx="3.2" opacity=".22" />
        <rect x="6.4" y="4.2" width="11.2" height="7.2" rx="3.2" opacity=".55" />
        <rect x="8.8" y="6.4" width="6.4" height="2.8" rx="1.4" />
      </template>

      <!-- 加号：两段圆角矩形，交叉处不留尖角 -->
      <template v-else-if="name === 'plus'">
        <rect x="10.7" y="4.2" width="2.6" height="15.6" rx="1.3" />
        <rect x="4.2" y="10.7" width="15.6" height="2.6" rx="1.3" />
      </template>

      <!-- 菜单/折叠：三条圆角横杠 -->
      <template v-else-if="name === 'menu'">
        <rect x="4" y="6.2" width="16" height="2.6" rx="1.3" />
        <rect x="4" y="10.7" width="16" height="2.6" rx="1.3" opacity=".72" />
        <rect x="4" y="15.2" width="11" height="2.6" rx="1.3" opacity=".55" />
      </template>

      <!-- 关闭：两段交叉的圆角条 -->
      <template v-else-if="name === 'close'">
        <rect x="10.8" y="4.4" width="2.4" height="15.2" rx="1.2"
              transform="rotate(45 12 12)" />
        <rect x="10.8" y="4.4" width="2.4" height="15.2" rx="1.2"
              transform="rotate(-45 12 12)" opacity=".72" />
      </template>

      <template v-else-if="name === 'chevron-down'">
        <!-- 两臂在底部端点汇合（不是绕同一点交叉！）；之前两条都绕 (12,11.5) ±42° 旋转，
             轮廓成了“×”，侧栏分组/展开/走势看起来都像关闭按钮。 -->
        <rect x="2.6" y="10.6" width="11" height="2.8" rx="1.4"
              transform="rotate(44 8.1 12)" />
        <rect x="10.4" y="10.6" width="11" height="2.8" rx="1.4"
              transform="rotate(-44 15.9 12)" opacity=".82" />
      </template>

      <template v-else-if="name === 'chevron-right'">
        <rect x="6.95" y="7.8" width="9.2" height="2.8" rx="1.4"
              transform="rotate(44 11.55 9.2)" />
        <rect x="6.95" y="13.4" width="9.2" height="2.8" rx="1.4"
              transform="rotate(-44 11.55 14.8)" opacity=".82" />
      </template>

      <template v-else-if="name === 'arrow-left'">
        <rect x="4" y="11" width="16" height="2.4" rx="1.2" />
        <rect x="4.4" y="7.2" width="8.4" height="2.4" rx="1.2"
              transform="rotate(-45 8.6 8.4)" opacity=".8" />
        <rect x="4.4" y="14.4" width="8.4" height="2.4" rx="1.2"
              transform="rotate(45 8.6 15.6)" opacity=".8" />
      </template>

      <!-- 搜索：圆环 + 短手柄，全部填充 -->
      <template v-else-if="name === 'search'">
        <circle cx="10.8" cy="10.8" r="6.4" opacity=".25" />
        <circle cx="10.8" cy="10.8" r="4.2" opacity=".75" />
        <circle cx="10.8" cy="10.8" r="2.1" />
        <rect x="14.2" y="15.4" width="6" height="2.8" rx="1.4"
              transform="rotate(45 17.2 16.8)" />
      </template>

      <template v-else-if="name === 'check'">
        <circle cx="12" cy="12" r="9.4" opacity=".18" />
        <path d="M9.6 16.4 5.7 12.5l1.7-1.7 2.2 2.2 6.9-6.9 1.7 1.7z" />
      </template>

      <template v-else-if="name === 'warning'">
        <circle cx="12" cy="12" r="9.4" opacity=".2" />
        <rect x="10.7" y="6.4" width="2.6" height="8.2" rx="1.3" />
        <circle cx="12" cy="17.2" r="1.6" />
      </template>

      <template v-else-if="name === 'info'">
        <circle cx="12" cy="12" r="9.4" opacity=".2" />
        <circle cx="12" cy="7.6" r="1.5" />
        <rect x="10.7" y="10.6" width="2.6" height="7.4" rx="1.3" />
      </template>

      <template v-else-if="name === 'more'">
        <circle cx="5.2" cy="12" r="1.9" opacity=".55" />
        <circle cx="12" cy="12" r="1.9" />
        <circle cx="18.8" cy="12" r="1.9" opacity=".55" />
      </template>

      <!-- 删除：圆角桶身 + 提手 + 盖沿 -->
      <template v-else-if="name === 'trash'">
        <rect x="4.6" y="6.8" width="14.8" height="2.2" rx="1.1" />
        <rect x="9.2" y="3.6" width="5.6" height="2.4" rx="1.2" opacity=".65" />
        <rect x="6.6" y="10.4" width="10.8" height="9.4" rx="2.6" opacity=".62" />
        <rect x="10.8" y="12.6" width="2.4" height="5.2" rx="1.2" opacity=".55" />
      </template>
    </g>
  </svg>
</template>

<style scoped>
.app-ico {
  display: block;
  flex: 0 0 auto;
  /* 光稍微从左上打过来：给填充色一点方向感，不做投影 */
  filter: drop-shadow(0 0.5px 0.5px rgba(255, 255, 255, 0.55));
}
@media (prefers-contrast: more) {
  .app-ico { filter: none; }
}
</style>
