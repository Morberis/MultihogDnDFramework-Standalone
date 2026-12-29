module.exports = {
    env: { node: true, es2023: true },
    parserOptions: { sourceType: 'module', ecmaVersion: 'latest' },
    overrides: [
        {
            files: ['**/*.jsx'],
            env: { node: false, browser: true },
            parserOptions: { ecmaFeatures: { jsx: true } },
        },
        { files: ['**/verify-browser.mjs'], env: { browser: true } },
    ],
};
