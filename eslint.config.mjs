import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'remotion/**/*', 'scenes/**/*', 'public/**/*']
  },
  firebaseRulesPlugin.configs['flat/recommended']
];
