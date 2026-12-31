import js from '@eslint/js'
import pluginVue from 'eslint-plugin-vue'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    name: 'data2x/ignores',
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  {
    name: 'data2x/browser-globals',
    files: ['src/**/*.{ts,vue}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.es2022 },
    },
  },
  {
    name: 'data2x/node-config-globals',
    files: ['*.config.{js,mjs,ts}', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  // ESLint 官方 recommended（JS 基础正确性规则）。
  js.configs.recommended,
  // TypeScript 官方 recommended（非 type-aware；类型错误由 vue-tsc 负责）。
  ...tseslint.configs.recommended,
  // Vue SFC 的 essential + strongly-recommended 规则（模板/脚本正确性与最佳实践）。
  ...pluginVue.configs['flat/strongly-recommended'],
  // 纯排版类规则（缩进、换行、引号、属性换行等）交由 formatter 处理，避免把历史格式
  // 差异混进质量门禁；这是 eslint-plugin-vue 官方提供的裁剪，不影响正确性规则。
  pluginVue.configs['no-layout-rules'],
  {
    name: 'data2x/vue-ts-parser',
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.vue'],
        sourceType: 'module',
      },
    },
  },
  {
    name: 'data2x/rules',
    files: ['**/*.{ts,vue}'],
    rules: {
      // 历史代码里存在显式 any：降级为 warning 以便逐步清理，但仍在 lint 输出中可见。
      // 门禁：package.json 的 `lint` 用 `--max-warnings=206`（审计基线）阻断警告净增；
      // 不要为了压数字把 error 规则降级或加 ignore（Mv.vue 等存量 any 由各视图逐步清理）。
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  {
    name: 'data2x/page-component-names',
    files: ['src/views/**/*.vue'],
    rules: {
      // src/views 下是路由页面组件（router.ts 静态 import），不是全局注册组件，不存在与
      // 原生 HTML 标签冲突的问题；文件名/路由名是既有约定，不为了 lint 重命名页面。
      // src/components 下仍启用该规则。
      'vue/multi-word-component-names': 'off',
    },
  },
)
