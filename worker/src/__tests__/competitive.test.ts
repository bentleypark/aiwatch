import { describe, it, expect } from 'vitest'
import { formatGitHubAlert } from '../competitive'

describe('formatGitHubAlert', () => {
  it('formats repo alert for Discord', () => {
    const alert = {
      key: 'github:seen:user/ai-status-tool',
      repo: {
        fullName: 'user/ai-status-tool',
        description: 'Real-time AI API status monitor',
        stars: 42,
        url: 'https://github.com/user/ai-status-tool',
        createdAt: '2026-04-08T10:00:00Z',
      },
    }
    const result = formatGitHubAlert(alert)
    expect(result.title).toBe('🔍 New Competitor Repo')
    expect(result.description).toContain('user/ai-status-tool')
    expect(result.description).toContain('42')
    expect(result.description).toContain('2026-04-08')
    expect(result.color).toBe(0x8b949e)
    expect(result.url).toBe('https://github.com/user/ai-status-tool')
  })
})
