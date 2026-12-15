module.exports = {
    env: { es2022: true, browser: true, jquery: true },
    parserOptions: { sourceType: 'module' },
    globals: { SillyTavern: 'readonly', toastr: 'readonly' },
    rules: {
        'no-dupe-keys': 'error',
        'no-undef': 'error',
        'no-unreachable': 'error',
    },
};
