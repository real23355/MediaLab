# MediaLab Web V0.1.0

RAW 自动识别失败时可在弹窗中手动输入宽高和其他解析参数，不依赖文件名。已打开的 RAW 也可重新配置；新参数验证通过后才替换预览。批量导入保留成功文件，失败的文件可以重试。

新增原始解码帧查看、对齐偏移、YUV 色彩参数与局部帧图；RAW/YUV 在 Worker 中解析/渲染并显示进度。浏览器会优先直接复用当前原生 VideoFrame，避免二次编码。部分 HEVC 码流独立定位可能失败，可先正常播放到该帧，或使用 Windows 版。原始 Plane 未由浏览器暴露时明确显示 RGB 预览取值，不反推 YUV。

本地优先的“视频码流与图像分析工具”。文件只在浏览器内存中处理，不上传到服务器。

## 功能

- 播放器按原比例居中。单路和 Compare 复用最近解码的目标帧及附近帧，按文件隔离，最多 96 帧且不超过 128 MiB，返回首页清空。
- RAW/YUV 大图优先用 WebGL 2 预览，无法使用时回退到 CPU。像素检查仍读原始数据。
- YUV / RAW / SYUV 自动识别、手动校正、预览与逐帧播放
- YUV 支持 YUV/RGB、Y、U、V 显示；4:2:0 色度分量按原生半宽半高查看，保留原始采样值
- YUV 高倍查看在每个 Y 像素格中叠加原始 Buffer 的 Y/U/V 值；按实际屏幕像素尺寸自动触发，只绘制可见范围，支持 Auto/Off 与 Compare
- 自动读取本项目样例 SYUV 的文件头、分辨率、151 B 数据偏移并优先识别 NV21
- HEIC / HEIF 本地解码与预览
- PNG / JPEG / BMP / WebP 普通图片本地预览与 Compare
- YUV / RAW / HEIC 支持一次选择最多 10 个文件，逐文件选择解析类型
- 解析后的 YUV / RAW / HEIC 文件以左侧标签页切换
- Bayer RAW10 Packed/Unpacked16、四种 Bayer、灰度/RGB、Auto Stretch、Black/Gain 与像素检查
- YUV / RAW / HEIC 支持鼠标位置缩放、拖拽平移、Fit、100% 和全屏
- H.264 / H.265 Annex-B 裸码流可追加多个文件并任意指定 Left/Right
- 图片 Compare 支持同步 Zoom/Pan/Fit/100%，不同分辨率按归一化图像坐标联动
- 视频 Compare 支持 Play Both、Pause Both、同步 Seek/Step 与轻量时间纠偏
- 播放或点击帧时显示醒目的当前帧标记
- 帧大小图含纵轴数值、最大帧、最小帧和平均帧统计

## 本地运行

需要 Node.js 22.13 或更高版本。

```bash
pnpm install
pnpm run dev
```

生产构建：

```bash
pnpm run build
pnpm run start
```

H.264 / H.265 分块读取，与 Windows 版按相同的 Annex-B 访问单元统计帧大小。画面播放依赖当前浏览器是否提供相应 WebCodecs 解码器；即使不能解码，结构与逐帧统计仍可用。含 B 帧时 Web 帧号为码流顺序，准确显示时间请以 Windows 版为准。

## 第三方组件

HEIC 解码使用 heic2any 0.0.4（MIT），浏览器端本地运行。详见 `THIRD_PARTY_NOTICES.txt`。
