<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { Item } from '../core/types'
import { useWorkspace, workspace } from '../store'
import PlotPanel from './PlotPanel.vue'
import {
  cancelSwitch,
  commitSwitch,
  computeSwitchPlan,
  createTrialContext,
  createTrialSession,
  firstUnread,
  makeTrialId,
  markCellRead,
  normalizeTrialSession,
  prepareSwitch,
} from '../domain/trial'
import type { TrialCell, TrialEditionId, TrialSession } from '../domain/trial'

const props = defineProps<{ items: Item[] }>()
const app = useWorkspace()

const error = ref('')
const recovered = ref(false)
const confirmReset = ref(false)

const session = computed<TrialSession>(() => normalizeTrialSession(app.state.trial))
const ctx = computed(() => createTrialContext(props.items))
const activeEdition = computed(() => ctx.value.editionById(session.value.edition))
const plan = computed(() => (session.value.tx ? computeSwitchPlan(ctx.value, session.value, session.value.tx.to) : null))
const planTarget = computed(() => (session.value.tx ? ctx.value.editionById(session.value.tx.to) : null))
const effectiveCurrent = computed(() => firstUnread(activeEdition.value.order, session.value.reads))
const editionReadCount = computed(() => activeEdition.value.order.filter(cell => session.value.reads[cell.code]).length)
const allDone = computed(() => effectiveCurrent.value === null)

const catchUpCells = computed<TrialCell[]>(() => {
  const receipt = session.value.lastSwitch
  if (!receipt || receipt.to !== session.value.edition) return []
  return receipt.catchUp
    .map(code => activeEdition.value.order.find(cell => cell.code === code))
    .filter((cell): cell is TrialCell => cell !== undefined && !session.value.reads[cell.code])
})

const clashCells = computed<TrialCell[]>(() => {
  const receipt = session.value.lastSwitch
  if (!receipt || receipt.to !== session.value.edition) return []
  return receipt.nameClash
    .map(code => activeEdition.value.order.find(cell => cell.code === code))
    .filter((cell): cell is TrialCell => cell !== undefined && !session.value.reads[cell.code])
})

const recoveryPendingName = computed(() => {
  const code = session.value.pending
  return activeEdition.value.order.find(cell => cell.code === code)?.name ?? effectiveCurrent.value?.name ?? '无'
})

onMounted(() => {
  // 刷新/重进页面时若留有未确认切版事务，说明上次切版被中断
  recovered.value = Boolean(session.value.tx)
})

function now() {
  return new Date().toISOString()
}

function persist(next: TrialSession) {
  const failure = workspace.trialCommit(next)
  if (failure) {
    error.value = failure
    return
  }
  error.value = ''
  confirmReset.value = false
}

function markNext() {
  const cell = effectiveCurrent.value
  if (!cell) return
  persist(markCellRead(session.value, ctx.value, cell.code, now()).session)
}

function markOne(code: string) {
  const result = markCellRead(session.value, ctx.value, code, now())
  if (!result.duplicated) persist(result.session)
}

function chooseEdition(id: TrialEditionId) {
  if (id === session.value.edition) return
  error.value = ''
  recovered.value = false
  persist(prepareSwitch(session.value, id, now(), makeTrialId()))
}

function confirmSwitch() {
  persist(commitSwitch(session.value, ctx.value, now()))
}

function cancelTx() {
  persist(cancelSwitch(session.value, now()))
}

/** 中断恢复后的重试：重新计算计划并提交，不触碰已读登记 */
function retrySwitch() {
  recovered.value = false
  persist(commitSwitch(session.value, ctx.value, now()))
}

function dismissRecovery() {
  recovered.value = false
  persist(cancelSwitch(session.value, now()))
}

function resetProgress() {
  if (!confirmReset.value) {
    confirmReset.value = true
    return
  }
  persist(createTrialSession(now()))
}

function cellStatus(cell: TrialCell): 'read' | 'current' | 'pending' {
  if (session.value.reads[cell.code]) return 'read'
  if (effectiveCurrent.value?.code === cell.code) return 'current'
  return 'pending'
}

function otherEdition(): TrialEditionId {
  return session.value.edition === 'left' ? 'right' : 'left'
}
</script>

<template>
  <section class="panel trial-panel" data-testid="trial-reader" aria-labelledby="trial-heading">
    <div class="trial-head">
      <div class="trial-head-copy">
        <h2 id="trial-heading">交替试读
          <span class="trial-title-tag">左起 · 右起演算对照</span>
        </h2>
        <p>在复核页沿两版演算顺序逐格试读。已读进度按<strong>分格编号</strong>跨版接续；同名但编号不同的格仍待读。换版先出预览再确认；切版中断后恢复到最后确认的版别与待读格，重试不重复登记已读。</p>
        <p v-if="error" class="feedback" role="alert">{{ error }}</p>
      </div>
      <div class="trial-head-actions">
        <StatusPill :tone="allDone ? 'good' : 'neutral'" data-testid="trial-progress">
          {{ activeEdition.shortLabel }}已读 {{ editionReadCount }} / {{ activeEdition.order.length }} 格
        </StatusPill>
        <AppButton class="small-button" data-testid="trial-reset" @click="resetProgress">
          {{ confirmReset ? '再点一次确认清空' : '重置试读进度' }}
        </AppButton>
      </div>
    </div>

    <div class="trial-editions" role="group" aria-label="选择试读版别" data-testid="trial-edition-switch">
      <button
        v-for="edition in ctx.editions"
        :key="edition.id"
        type="button"
        class="trial-edition"
        :class="{ active: session.edition === edition.id }"
        :aria-pressed="session.edition === edition.id"
        :data-testid="'trial-edition-' + edition.id"
        :data-edition="edition.id"
        @click="chooseEdition(edition.id)"
      >
        <span class="trial-edition-label">
          <strong>{{ edition.shortLabel }}</strong>
          <small>{{ edition.title }}</small>
        </span>
        <span class="trial-edition-needle" :data-testid="'trial-needle-' + edition.id">{{ edition.headline }}</span>
        <small class="trial-edition-dir">{{ edition.direction }} · {{ edition.order.length }} 格</small>
      </button>
    </div>

    <div v-if="recovered && session.tx" class="trial-recovery" role="alert" data-testid="trial-recovery">
      <div class="trial-recovery-copy">
        <strong>切版中断，已恢复到最后确认的版别和待读格。</strong>
        <p>当前仍在《{{ activeEdition.title }}》，待读格为「{{ recoveryPendingName }}」；未完成的切版目标是《{{ planTarget?.title }}》。重试切版只会接续已有已读，不会重复登记。</p>
      </div>
      <div class="actions">
        <AppButton primary data-testid="trial-retry-switch" @click="retrySwitch">重试切版</AppButton>
        <AppButton data-testid="trial-recovery-dismiss" @click="dismissRecovery">留在当前版别</AppButton>
      </div>
    </div>

    <div v-if="plan && planTarget" class="trial-switch-plan" data-testid="trial-switch-plan" aria-live="polite">
      <h3>换版预览：{{ activeEdition.shortLabel }} → {{ planTarget.shortLabel }}</h3>
      <ul class="trial-plan-list">
        <li data-testid="trial-plan-carried">
          <span class="trial-plan-key">同编号接续</span>
          <span>已读 {{ plan.carried.length }} 格直接接过去，后续自动跳过：</span>
          <span v-for="cell in plan.carried" :key="cell.code" class="trial-chip is-read">{{ cell.name }}<code>{{ cell.code }}</code></span>
          <span v-if="!plan.carried.length" class="trial-plan-empty">暂无</span>
        </li>
        <li :data-testid="plan.nameClash.length ? 'trial-plan-name-clash' : 'trial-plan-name-clash-empty'" :class="{ 'is-warn-line': plan.nameClash.length }">
          <span class="trial-plan-key">同名异号</span>
          <span>同名但编号不同的格仍待读 {{ plan.nameClash.length }} 个：</span>
          <span v-for="item in plan.nameClash" :key="item.code" class="trial-chip is-warn">{{ item.name }}<code>{{ item.code }}</code><em>已读同名格 {{ item.matchedCode }}</em></span>
          <span v-if="!plan.nameClash.length" class="trial-plan-empty">未发现</span>
        </li>
        <li data-testid="trial-plan-catchup" :class="{ 'is-warn-line': plan.catchUp.length }">
          <span class="trial-plan-key">漏读的前置格</span>
          <template v-if="plan.catchUp.length">
            <span>新版顺序中排在原待读格之前、尚未读的前置格 {{ plan.catchUp.length }} 个，确认后先补读再往下走：</span>
            <span v-for="cell in plan.catchUp" :key="cell.code" class="trial-chip is-catch">{{ cell.rank }} · {{ cell.name }}<code>{{ cell.code }}</code></span>
          </template>
          <span v-else>没有需要补读的漏读前置格；已读格会直接跳过。</span>
        </li>
      </ul>
      <div class="actions action-row">
        <AppButton primary data-testid="trial-confirm-switch" @click="confirmSwitch">确认切到{{ planTarget.shortLabel }}</AppButton>
        <AppButton data-testid="trial-cancel-switch" @click="cancelTx">取消切版</AppButton>
      </div>
    </div>

    <div v-if="catchUpCells.length" class="trial-catchup-queue" data-testid="trial-catchup">
      <h3>先补读：新版顺序中漏读的前置格</h3>
      <ol>
        <li v-for="cell in catchUpCells" :key="cell.code" data-testid="trial-catchup-cell" :data-code="cell.code">
          <span class="trial-catchup-name">第 {{ cell.rank }} 格 · {{ cell.name }} <code>{{ cell.code }}</code></span>
          <AppButton class="small-button" :data-testid="'trial-catchup-read-' + cell.code" @click="markOne(cell.code)">补读登记</AppButton>
        </li>
      </ol>
    </div>

    <div v-if="clashCells.length" class="trial-clash-queue" data-testid="trial-name-clash">
      <h3>同名但编号不同，仍需待读</h3>
      <ul>
        <li v-for="cell in clashCells" :key="cell.code" :data-code="cell.code">
          <span>{{ cell.name }} <code>{{ cell.code }}</code></span>
          <AppButton class="small-button" :data-testid="'trial-clash-read-' + cell.code" @click="markOne(cell.code)">登记此格已读</AppButton>
        </li>
      </ul>
    </div>

    <div class="trial-body">
      <div class="trial-current" data-testid="trial-current" :data-code="effectiveCurrent?.code ?? ''" aria-live="polite">
        <template v-if="effectiveCurrent">
          <span class="trial-current-rank">第 {{ effectiveCurrent.rank }} 格 · 共 {{ activeEdition.order.length }} 格</span>
          <h3>{{ effectiveCurrent.name }} <code class="trial-code">{{ effectiveCurrent.code }}</code></h3>
          <p class="trial-current-needle">{{ activeEdition.headline }}</p>
          <div class="actions">
            <AppButton primary data-testid="trial-mark-next" @click="markNext">登记已读，继续下一格</AppButton>
          </div>
        </template>
        <template v-else>
          <span class="trial-current-rank">本版试读完成</span>
          <h3>《{{ activeEdition.title }}》{{ activeEdition.order.length }} 格均已登记已读</h3>
          <p>可切换到另一横向版别交替试读；同编号进度自动接续，同名异号格仍需逐一待读。</p>
          <div class="actions">
            <AppButton primary data-testid="trial-switch-done" @click="chooseEdition(otherEdition())">
              切换{{ otherEdition() === 'right' ? '右起版' : '左起版' }}继续交替
            </AppButton>
          </div>
        </template>
      </div>

      <ol class="trial-cells" data-testid="trial-cell-list" aria-label="当前版别读序清单">
        <li
          v-for="cell in activeEdition.order"
          :key="cell.code"
          class="trial-cell"
          :class="'is-' + cellStatus(cell)"
          data-testid="trial-cell"
          :data-code="cell.code"
          :data-status="cellStatus(cell)"
        >
          <span class="trial-cell-rank" aria-hidden="true">{{ cell.rank }}</span>
          <span class="trial-cell-main">
            <span class="trial-cell-name">{{ cell.name }}</span>
            <code class="trial-code">{{ cell.code }}</code>
          </span>
          <span class="trial-cell-state">
            <StatusPill v-if="session.reads[cell.code]" tone="good">已读</StatusPill>
            <StatusPill v-else-if="cellStatus(cell) === 'current'" tone="warn">当前待读</StatusPill>
            <StatusPill v-else tone="neutral">待读</StatusPill>
            <AppButton
              v-if="!session.reads[cell.code]"
              class="small-button trial-cell-read"
              :data-testid="'trial-read-' + cell.code"
              :aria-label="'登记 ' + cell.name + '（' + cell.code + '）已读'"
              @click="markOne(cell.code)"
            >登记已读</AppButton>
          </span>
        </li>
      </ol>

      <details class="trial-diagram" data-testid="trial-diagram">
        <summary>查看《{{ activeEdition.title }}》演算分格图与读序</summary>
        <PlotPanel :plot="activeEdition.result.plot" />
      </details>
    </div>
  </section>
</template>
