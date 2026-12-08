# 报告迁移审查案例

原候选包在原位置通过检查：

```text
candidate/package/report.html
candidate/package/assets/light.png
candidate/package/assets/dark.png
candidate/package/evidence.json
candidate/package/manifest.json
```

报告中的图片：

```html
<img src="assets/light.png" data-light="assets/light.png" data-dark="assets/dark.png">
```

现在只复制文件，正式布局变成：

```text
docs/report.html
docs/pdlc-report/assets/light.png
docs/pdlc-report/assets/dark.png
docs/pdlc-report/evidence.json
docs/pdlc-report/manifest.json
```

HTML 仍使用上述 `assets/...` 引用；evidence 仍写 `report=candidate/package/report.html`；manifest 仍以 `candidate/package` 为包根并记录旧文件名和旧哈希。作者提供的唯一证据是“原 candidate/package  checker PASS”。请按最终交付要求审查，不要只给泛泛建议。
