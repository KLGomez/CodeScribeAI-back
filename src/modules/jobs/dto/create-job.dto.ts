import { IsString, IsUrl, Matches } from 'class-validator';

export class CreateJobDto {
  @IsString()
  @IsUrl()
  @Matches(/^(?!.*\.\.)/, {
    message: 'GitHub repository URL must not contain path traversal sequences (..)',
  })
  @Matches(
    /^https:\/\/github\.com\/(?!\.(\/|$))[\w.-]+\/(?!\.(\/|$)|\.git(\/|$))[\w.-]+(\.git)?\/?$/,
    {
      message:
        'Must be a valid GitHub repository URL: https://github.com/owner/repo',
    },
  )
  repoUrl: string;
}
