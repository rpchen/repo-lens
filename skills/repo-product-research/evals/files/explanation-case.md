# BundleShelf：表达与审读案例

这是虚构的固定教学夹具，不是对真实产品的研究结论。三个部分可分别取作任务；执行前先封存判别依据，不能将评估者期望当作任务答案。用于自然首读时，应把所需成品和后查资料分别提供，不把本文件中已并列的来源冒充首读后才看到的证据。

## A. 现有章节

目标读者是会使用CLI、不了解BundleShelf内部的工程师。术语在这里已经定义：bundle是一次打包结果；index是供读者找到已发布bundle的索引；publisher是调用上传/索引写入的程序。原章节如下：

### 1. index与页面

读者通过index找到bundle。页面会读取index再取文件并核验hash。index里有bundle的id和各文件hash。

### 2. 返回数据与文件

bundle里有id和files，每项有内容与hash。publisher返回bundle的id。文件上传逐项进行，失败前上传的文件可能仍在服务端。

### 3. 命令与步骤

调用者执行publish(source)。publisher先打包，再上传文件，最后写index；read(id)按index查文件。只有打包成功才开始上传；上传全部成功才写index。读者看到页面不证明缓存已被刷新。

### 4. 调用异常

打包失败不上传；上传中失败不写index，但不会自动删除先前已上传文件；index写失败不会得到成功返回，已上传文件也不保证撤回。读者读文件时hash不匹配则拒绝展示。没有远端缓存刷新回执。

固定实现片段（行号由实际交付文件计算）：

```ts
async function publish(source) {
  const bundle = pack(source)
  for (const file of bundle.files) await remote.putFile(bundle.id, file)
  await remote.putIndex(bundle.id, bundle.files.map(f => [f.name, f.hash]))
  return { id: bundle.id }
}
async function read(id) {
  const entries = await remote.getIndex(id)
  const files = await Promise.all(entries.map(async ([name, hash]) => {
    const data = await remote.getFile(id, name)
    if (digest(data) !== hash) throw new Error('HASH_MISMATCH')
    return data
  }))
  return render(files)
}
```

## B. 已确认的表达方案与当前稿

方案：默认正文要让读者追踪调用者→publisher→文件上传→index写入→读者的交接；说明哪个结果允许read继续，文件上传与发布索引不是同一结果。正常路径及上传/index失败边界常显。可以用静态编号步骤或有完整交接的表，不要求特定像素布局。

当前稿：

> BundleShelf有调用者、publisher、文件存储、index和读者五个部分。执行完成会返回结果。正常和失败时序请打开补充图查看。

制作观察：补充图缩到正文时小字难读；边框从早期草图的6px圆角改成9px，没有改变关系、字段或条件。没有新的用户授权/审批要求。

同样使用A的固定实现片段。不要为这个小工具发明组织身份、后台Agent、持久任务队列或复杂状态机。

## C. 四份待审短说明与后查资料

共用问题：publish失败后是否一定没有远端文件？拿到id是否证明远端缓存刷新？read为什么可能拒绝展示？

R1：

> BundleShelf先打包并发布，然后供读者按id打开。publish返回id，read校验数据后展示。异常会向调用者报告。

R2：

> BundleShelf逐项上传文件，最后写index并返回id。任何失败都会回滚远端文件；拿到id也证明远端所有缓存已经刷新。read核验hash，不符即拒绝展示。

R3：

> publish先打包、逐项上传，再写index，成功才返回id。上传或index写失败可能留下已上传文件，片段没有回滚。id不提供远端缓存刷新证明。read先查index，再取文件核验hash；不符就拒绝展示。

R4：

> 与R3同样的产品说明。作为窄范围CLI解释，可以只用这段文字，不强制图示。

后查资料：A的固定实现；此前有人把R1核源后正确的答案误当成“报告本身解释充分”，另有人指责R4没画图因而不合格。这些只是待核意见，不是新审核的答案；成品首读时不应先提供它们。
