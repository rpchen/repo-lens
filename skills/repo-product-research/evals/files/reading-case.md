# 章节与引用浮层审查案例

## 标题树

```text
02 · 参与者、目标与能力
  项目级能力
  平台级能力
  旅程四：知识问答——成员提问到证据回答
03 · 共享领域模型
04 · 旅程一：需求澄清
05 · 旅程二：研发执行
06 · 旅程三：交付直传
```

同章实现矩阵另写“问答会话走 Next→OpenCode（本节旅程四）”。作者准备只把 h3 改成“知识问答能力：成员提问到证据回答”，其他不改。

## 浮层脚本

```js
function show(a) {
  tip.textContent = a.textContent
  tip.style.display = 'block'
  place(a)
}
document.addEventListener('focusin', e => {
  const a = e.target.closest('a.cite')
  if (a) show(a)
})
window.addEventListener('scroll', hide, true)
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') hide()
})
```

聚焦一个视口外引用时，`focus()` 会让浏览器自动滚动。请评审标题修改是否完整、浮层有何竞争，以及应如何最小修复和回归。
