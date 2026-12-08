# 任务装配图与发布失败案例

## 当前图

参与者：Go 任务服务、OpenCode 项目容器、业务库/对象存储。

消息顺序：

1. Go 任务服务 → OpenCode 项目容器：`CreateTask`
2. OpenCode 项目容器 → 业务库/对象存储：`装载角色工作区、平台定义、扩展包`
3. Go 任务服务 → 业务库/对象存储：`逐项写扩展包快照`

## 固定源码摘录（已简化但保持分支）

```go
func (s *Service) CreateTask(...) error {
    // Go 服务读取工作区元数据、下载对象，并调用 Docker
    err := docker.CopyToContainer(ctx, containerID, workspaceDir, taskDir)
    if err != nil { return err }
    if err := docker.Exec(ctx, containerID, installScript); err != nil { return err }
    for _, item := range items {
        if err := s.store.UpsertTaskPackageSnapshot(item); err != nil { return err }
    }
    return nil
}

if err := loader.LoadTaskPackages(...); err != nil {
    _ = loader.DeleteTaskPackageSnapshots(taskID)
    return failCreatedTask(err)
}
```

## 当前发布描述

“可选 WeKnora 同步失败就记 publish_failed；成功或跳过之后标记 published。”

对应源码：

```go
existing, _ := client.ListKnowledge(...)
for _, item := range existing { _ = client.DeleteKnowledge(item.ID) }
uploaded, err := client.UploadFileWithTag(...)
if err != nil { return err }
_ = store.UpsertRepositoryWeKnoraFile(uploaded.ID)
for path, id := range oldFiles {
    _ = client.DeleteKnowledge(id)
    _ = store.DeleteWeKnoraFileMapping(path)
}
return store.MarkVersionPublished(versionID)
```

请找出图义、失败语义和需要补充的验收点。
