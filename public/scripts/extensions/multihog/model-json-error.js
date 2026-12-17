/** Describe JSON syntax failures without echoing parser excerpts of model output. */
export function jsonSyntaxHint(error) {
    const message = String(error?.message || '');
    const position = /\bposition (\d+)(?: \(line (\d+) column (\d+)\))?$/.exec(message);
    const near = position?.[2] ? ` near line ${position[2]}, column ${position[3]}`
        : position ? ` near character offset ${position[1]}` : '';
    if (message === 'Unexpected end of JSON input') return 'JSON ended early. Close all strings, arrays, and objects.';
    return `Invalid JSON${near}. Use double-quoted keys and strings, escape line breaks in strings, and check commas and closing brackets.`;
}
