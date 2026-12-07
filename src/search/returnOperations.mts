import ts from 'typescript-parser';
import { langFamily, parseTs } from '../index/parser.mjs';

const PREDICATES = new Set(['includes', 'has', 'startsWith', 'endsWith']);

function unwrap(expr) {
    while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
    return expr;
}

function callableOf({ file, kind, content }) {
    if (langFamily(file) !== 'ts' || !['function', 'method'].includes(kind)) return;
    if (kind === 'method') {
        const [wrapper] = parseTs(file, 'class C {\n' + content + '\n}').statements;
        return wrapper && ts.isClassDeclaration(wrapper) ? (wrapper.members[0] && ts.isMethodDeclaration(wrapper.members[0]) ? wrapper.members[0] : undefined) : undefined;
    }
    const [statement] = parseTs(file, content).statements;
    if (statement && ts.isFunctionDeclaration(statement)) return statement;
    // Variable chunks start at the binding and omit const/let/var.
    const [binding] = parseTs(file, 'const ' + content).statements;
    const value = binding && ts.isVariableStatement(binding) ? binding.declarationList.declarations[0]?.initializer : undefined;
    return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined;
}

function returnedExpression(body) {
    if (!body || !ts.isBlock(body)) return unwrap(body);
    const last = body.statements.at(-1);
    return last && ts.isReturnStatement(last) ? unwrap(last.expression) : undefined;
}

function memberCall(expr) {
    if (!expr || !ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) return;
    return { name: expr.expression.name.text, receiver: expr.expression.expression, args: expr.arguments };
}

function lengthDivisor(expr) {
    const node = unwrap(expr);
    const candidate = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken ? unwrap(node.left) : node;
    return ts.isPropertyAccessExpression(candidate) && candidate.name.text === 'length';
}

function aggregation(expr, call) {
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.SlashToken && lengthDivisor(expr.right)) {
        return 'divide-by-length';
    }
    if (!call) return;
    if (['min', 'max'].includes(call.name) && ts.isIdentifier(call.receiver) && call.receiver.text === 'Math'
        && call.args.length === 1 && ts.isSpreadElement(call.args[0])) return call.name;
    const [callback, seed] = call.args;
    if (call.name !== 'reduce' || !seed || !ts.isNumericLiteral(seed) || Number(seed.text) !== 0
        || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return;
    const [acc, value] = callback.parameters;
    const body = returnedExpression(callback.body);
    if (acc && value && body && ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.PlusToken
        && ts.isIdentifier(body.left) && ts.isIdentifier(body.right)
        && body.left.text === acc.name.getText() && body.right.text === value.name.getText()) return 'sum';
}

function whitespacePattern(expr) {
    return expr && ts.isRegularExpressionLiteral(expr) && /^\/\\s\+\/[gu]*$/.test(expr.text);
}

function whitespaceSeparator(call) {
    if (call?.name === 'replace' && call.args.length >= 2 && whitespacePattern(call.args[0]) && ts.isStringLiteral(call.args[1])) return call.args[1].text;
    if (call?.name !== 'join' || call.args.length !== 1 || !ts.isStringLiteral(call.args[0])) return;
    let split = memberCall(call.receiver);
    if (split?.name === 'filter' && split.args.length === 1 && ts.isIdentifier(split.args[0]) && split.args[0].text === 'Boolean') {
        split = memberCall(split.receiver);
    }
    if (split?.name === 'split' && whitespacePattern(split.args[0])) return call.args[0].text;
}

// Partial return sketches spot clear differences between very similar chunks. Unknown operations
// are left to the semantic score, including Python and functions with indirect returns.
export function returnOperation(item) {
    const callable = callableOf(item);
    const expr = returnedExpression(callable?.body);
    if (!expr) return;
    const call = memberCall(expr);
    const aggregate = aggregation(expr, call);
    if (aggregate) return { key: 'array-aggregation', value: aggregate };
    const separator = whitespaceSeparator(call);
    if (separator !== undefined) return { key: 'whitespace-separator', value: separator };

    const negated = ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken;
    const predicate = negated ? memberCall(unwrap(expr.operand)) : call;
    if (!PREDICATES.has(predicate?.name)) return;
    const params = callable.parameters.map(({ name }) => ts.isIdentifier(name) ? name.text : null);
    const inputs = [predicate.receiver, ...predicate.args].map(node => ts.isIdentifier(node) ? params.indexOf(node.text) : -1);
    if (inputs.every(index => index >= 0)) return { key: 'predicate:' + predicate.name + ':' + inputs.join(','), value: negated };
}
