/**
 * A simple test file without external dependencies to diagnose Jest issues
 */

describe('Simple Tests', () => {
  it('should pass a basic test', () => {
    const sum = [1, 1].reduce((total, n) => total + n, 0);
    expect(sum).toBe(2);
  });

  it('should handle async operations', async () => {
    const result = await Promise.resolve('success');
    expect(result).toBe('success');
  });
});
