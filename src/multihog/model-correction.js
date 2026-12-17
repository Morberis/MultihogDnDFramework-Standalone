/** Add only the bounded validation reason to a fresh attempt. */
export function modelCorrection(error) {
    if (!error?.message) return [];
    return [{ role: 'user', content: `## PREVIOUS ATTEMPT
The previous output was rejected. Follow the original instructions and return a complete replacement.
Validation error: ${JSON.stringify(error.message.slice(0, 1000))}` }];
}
