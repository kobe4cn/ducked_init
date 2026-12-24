// app/lib/concept-limits.ts —— 业务概念的字段上限（ADR-0063，#1608）：名称与定义的长度上限、关联条目的个数上限。
// 服务端校验（.server/knowledge/concepts）与页面控件的 maxLength、选择器的上限共用同一份；页面组件也引用这些常量，
// 所以不能留在 .server 模块里让路由去 import——React Router 只从 loader / action 剥离服务端代码，组件引用会把
// .server 模块整个拉进客户端 bundle（vite 报 Server-only module referenced by client，页面加载失败）
export const CONCEPT_NAME_MAX_LENGTH = 30;
export const CONCEPT_DEFINITION_MAX_LENGTH = 500;
export const CONCEPT_RELATED_MAX = 10;
