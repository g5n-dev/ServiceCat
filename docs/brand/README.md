# 客服喵

![四种客服喵图标](servicecat-colors.png)

[线上使用的 SVG](../../public/cat.svg) 沿用工作台原有的猫头、白色眼罩和竖眼。耳机扣在右耳外沿，麦杆从耳根绕到下巴。可下载[透明底 PNG](servicecat-headset.png)，尺寸为 1024 × 1024。

在「外观与语言」中，客服喵图标默认跟随主题，也可以单独选定翡翠、海蓝、紫罗兰或琥珀。偏好按租户和账号保存在当前浏览器中。四个颜色共用一份 SVG，通过页面地址片段选择配色。编辑猫脸时请一起核对[虚拟形象的嘴型](../../web/SoundField.tsx)。

## 仓库横幅

[横幅源文件](banner.html)复用工作台图标和 Manrope 字体。运行 `npm ci` 后用 Chrome 打开，按 1280 × 268 视口和 1.5 倍像素比导出透明背景的 [banner.png](banner.png)。三种语言的首页共用同一份横幅。

## 设计参考

探索阶段使用内置 imagegen。最后一轮参考图采用下方提示词。定稿回到原始 SVG，按右耳贴合要求调整耳罩和话筒，再通过 Chrome 直接导出上面的两份 PNG。

> Use image 1 as the BASE. Reproduce the original ServiceCat mark of image 1 EXACTLY, including the flat solid teal cat head shape with straight-sided triangular ears and a SINGLE white horizontal rounded visor with exactly two vertical teal pill-shaped eyes inside. No mouth, no nose, no whiskers, no inner ears, no stripes. Do not embellish or redraw any of the facial features. Keep the entire original cat head identical to image 1. Add ONLY the RIGHT earpiece, short ball-tipped antenna and boom mic from image 2. Image 2 is a donor for headset ONLY. Keep the single dark navy vertical rounded ear pad with thin white outline on viewer's RIGHT outside edge of the face. Give this earpiece a single short outward leaning antenna, with a small teal ball tip and white keyline, clear of cat ear and not cropped. A short navy curved boom extends down from right ear pad, curving left along the lower jaw with a white outline, ending in a small horizontal navy capsule below the white visor. Keep face completely unobstructed. Single-ear headset only, no headband, nothing on the left side of cat. Professional, precise, perfectly flat logo, sharp clean geometry. Centered, transparent square canvas, with small clear margins. No text, no shadows, no gradients, no background tile.
