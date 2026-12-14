# 依赖声明

本插件依赖以下包，均由 DSH 运行环境提供，无需单独安装：

- `@deepseek-ai/schemastery`（>=3.18.4 <4）——用于声明配置结构，peerDependency
- `undici`（随 DSH 安装，8.x）——Node 网络库，通过运行时动态加载

## 运行时要求

- DSH（DeepSeek Harness）>= 0.3.0-alpha.1
- Node >= 22（undici SOCKS5 支持需较新版本）

## 第三方资源

- 图标（icon.svg）为原创 SVG，无第三方版权依赖。
