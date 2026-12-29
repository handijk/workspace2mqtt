import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
    {
        ignores: ['node_modules/**'],
    },
    js.configs.recommended,
    prettier,
    {
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 2025,
            sourceType: 'module',
            globals: {
                ...globals.node,
            },
        },
        rules: {
            'no-unused-vars': ['error', {argsIgnorePattern: '^_'}],
            // No failure is dropped unseen. A handler must take the error (and no-unused-vars makes it use
            // it): tell "not there" from "failed", say it, or rethrow. A calendar feed stood still for
            // months behind a `.catch(() => undefined)`.
            'no-restricted-syntax': [
                'error',
                {
                    selector: 'CatchClause[param=null]',
                    message:
                        'Bind the error and look at it: a catch that cannot see the error cannot tell "not there" from "failed".',
                },
                {
                    selector: "CallExpression[callee.property.name='catch'] > :function[params.length=0]",
                    message: 'Take the error and look at it: say it (log, item, result) or rethrow.',
                },
                {
                    selector:
                        "CallExpression[callee.property.name='then'][arguments.length=2] > :function[params.length=0]:nth-child(2)",
                    message: 'Take the error and look at it: say it (log, item, result) or rethrow.',
                },
                {
                    // The same handler with its error named away: `_err` passes no-unused-vars.
                    selector: 'CallExpression[callee.property.name=/^(catch|then)$/] > :function[params.0.name=/^_/]',
                    message: 'Take the error and look at it: say it (log, item, result) or rethrow.',
                },
            ],
        },
    },
];
