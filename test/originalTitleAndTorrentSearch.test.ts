import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  hasCyrillic,
  isValidOriginalTitle,
  pickOriginalTitleFromAnime365,
  isDirectTorrentQuery,
  splitQueryAndEpisode,
  resolveOriginalTitleFromApis
} = require('../electron/services/animeApiService.cjs');

describe('originalTitle validation & extraction', () => {
  it('detects Cyrillic including mixed Russian/Latin titles', () => {
    expect(hasCyrillic('Киберпанк: Бегущие по краю 2')).toBe(true);
    expect(hasCyrillic('Некий ITEM тёмной стороны')).toBe(true);
    expect(hasCyrillic('Toaru Anbu no ITEM')).toBe(false);
    expect(hasCyrillic('Cyberpunk: Edgerunners 2')).toBe(false);
  });

  it('validates originalTitle strictly as non-Cyrillic Latin text', () => {
    expect(isValidOriginalTitle('')).toBe(false);
    expect(isValidOriginalTitle('   ')).toBe(false);
    expect(isValidOriginalTitle('Некий ITEM тёмной стороны')).toBe(false);
    expect(isValidOriginalTitle('とある暗部の少女共棲')).toBe(false);
    expect(isValidOriginalTitle('Toaru Anbu no ITEM')).toBe(true);
    expect(isValidOriginalTitle('Cyberpunk: Edgerunners 2')).toBe(true);
  });

  it('extracts English or Romaji title from Anime365 seriesDetails', () => {
    expect(
      pickOriginalTitleFromAnime365({
        title: 'Некий ITEM тёмной стороны',
        titles: {
          ru: 'Некий ITEM тёмной стороны',
          romaji: 'Toaru Anbu no ITEM',
          en: 'A Certain Dark Side\'s ITEM'
        }
      })
    ).toBe("A Certain Dark Side's ITEM");

    expect(
      pickOriginalTitleFromAnime365({
        title: 'Провожающая в последний путь Фрирен',
        titles: {
          ru: 'Провожающая в последний путь Фрирен',
          romaji: 'Sousou no Frieren',
          en: ''
        }
      })
    ).toBe('Sousou no Frieren');

    expect(
      pickOriginalTitleFromAnime365({
        title: 'Только русское название',
        titles: { ru: 'Только русское название' }
      })
    ).toBe('');
  });

  it('splits trailing episode numbers and recognizes direct torrent links', () => {
    expect(splitQueryAndEpisode('Некий ITEM тёмной стороны 09')).toEqual({
      baseTitle: 'Некий ITEM тёмной стороны',
      episodePart: '09'
    });
    expect(splitQueryAndEpisode('Cyberpunk: Edgerunners 2')).toEqual({
      baseTitle: 'Cyberpunk: Edgerunners',
      episodePart: '2'
    });
    expect(splitQueryAndEpisode('Sousou no Frieren')).toEqual({
      baseTitle: 'Sousou no Frieren',
      episodePart: ''
    });

    expect(isDirectTorrentQuery('magnet:?xt=urn:btih:abc')).toBe(true);
    expect(isDirectTorrentQuery('https://example.com/file.torrent')).toBe(true);
    expect(isDirectTorrentQuery('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(isDirectTorrentQuery('Некий ITEM тёмной стороны 09')).toBe(false);
  });
});

describe('resolveOriginalTitleFromApis', () => {
  it('preserves an existing valid originalTitle without calling external APIs', async () => {
    const httpClient = { get: vi.fn() };
    const result = await resolveOriginalTitleFromApis({
      title: 'Провожающая в последний путь Фрирен',
      originalTitle: 'Sousou no Frieren',
      httpClient
    });
    expect(result).toBe('Sousou no Frieren');
    expect(httpClient.get).not.toHaveBeenCalled();
  });

  it('repairs missing or Cyrillic originalTitle from Anime365 seriesDetails first', async () => {
    const httpClient = { get: vi.fn() };
    const result = await resolveOriginalTitleFromApis({
      title: 'Некий ITEM тёмной стороны',
      originalTitle: 'Некий ITEM тёмной стороны',
      anime365Details: {
        titles: {
          ru: 'Некий ITEM тёмной стороны',
          romaji: 'Toaru Anbu no ITEM',
          en: "A Certain Dark Side's ITEM"
        }
      },
      httpClient
    });
    expect(result).toBe("A Certain Dark Side's ITEM");
    expect(httpClient.get).not.toHaveBeenCalled();
  });

  it('resolves via Shikimori direct ID from project links', async () => {
    const httpClient = {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 52991,
          name: 'Sousou no Frieren',
          english: ["Frieren: Beyond Journey's End"]
        }
      })
    };

    const result = await resolveOriginalTitleFromApis({
      title: 'Провожающая в последний путь Фрирен',
      originalTitle: '',
      links: JSON.stringify({ shikimori: 'https://shikimori.io/animes/z52991-sousou-no-frieren' }),
      httpClient
    });

    expect(result).toBe("Frieren: Beyond Journey's End");
    expect(httpClient.get).toHaveBeenCalledWith(
      'https://shikimori.io/api/animes/52991',
      expect.any(Object)
    );
  });

  it('resolves via Shikimori search and details when links are absent', async () => {
    const httpClient = {
      get: vi.fn()
        .mockResolvedValueOnce({
          data: [
            { id: 12345, name: 'Toaru Anbu no ITEM', russian: 'Некий ITEM тёмной стороны' }
          ]
        })
        .mockResolvedValueOnce({
          data: {
            id: 12345,
            name: 'Toaru Anbu no ITEM',
            english: ["A Certain Dark Side's ITEM"]
          }
        })
    };

    const result = await resolveOriginalTitleFromApis({
      title: 'Некий ITEM тёмной стороны',
      originalTitle: '',
      httpClient
    });

    expect(result).toBe("A Certain Dark Side's ITEM");
  });

  it('falls back to Jikan/MAL when Shikimori fails', async () => {
    const httpClient = {
      get: vi.fn()
        .mockRejectedValueOnce(new Error('Shikimori down'))
        .mockResolvedValueOnce({
          data: {
            data: [
              { title: 'Cyberpunk: Edgerunners 2', title_english: 'Cyberpunk: Edgerunners II' }
            ]
          }
        })
    };

    const result = await resolveOriginalTitleFromApis({
      title: 'Киберпанк: Бегущие по краю 2',
      originalTitle: '',
      httpClient
    });

    expect(result).toBe('Cyberpunk: Edgerunners II');
  });

  it('never returns a Russian title when no API can resolve it', async () => {
    const httpClient = {
      get: vi.fn().mockResolvedValue({ data: [] })
    };

    const result = await resolveOriginalTitleFromApis({
      title: 'Несуществующее аниме',
      originalTitle: 'Несуществующее аниме',
      httpClient
    });

    expect(result).toBe('');
  });
});
