import { IsString, IsUrl, Matches } from 'class-validator';

export class AnalyzeRepoDto {
  @IsString()
  @IsUrl()
  @Matches(/^(?!.*\.\.)/, {
    message: 'La URL de GitHub no puede contener secuencias de path traversal (..)',
  })
  @Matches(
    /^https:\/\/github\.com\/(?!\.(\/|$))[\w.-]+\/(?!\.(\/|$)|\.git(\/|$))[\w.-]+(\.git)?\/?$/,
    {
      message:
        'Ingresa una URL válida de GitHub: https://github.com/owner/repositorio',
    },
  )
  repoUrl: string;
}
